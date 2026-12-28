#!/usr/bin/env python3
"""PFI-264: load on a seeded disposable stack.

  python3 -I scripts/perf/load.py --scenario mixed --run RUN_DIR --warmup 900 --steady 7200
  python3 -I scripts/perf/load.py --scenario burst --run RUN_DIR [--writers 20 --projects 1 --seconds 30]
  python3 -I scripts/perf/load.py --scenario abuse --run RUN_DIR [--seconds 60]
  python3 -I scripts/perf/load.py --scenario faults --run RUN_DIR [--outage 300]

mixed writes RUN_DIR/load.csv (sockets, notification latency) and requests.tsv (what the generator measured);
faults writes faults.csv. burst and abuse write <scenario>.json and print it.
"""
import argparse
import asyncio
import base64
import json
import multiprocessing
import os
import random
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import api  # noqa: E402
import logs  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
UPLOAD_BYTES = 1024 * 1024


class Out:
    """Appends lines to a file from any thread."""

    def __init__(self, path, separator):
        self.handle = open(path, 'a', buffering=1 << 16)
        self.separator, self.lock = separator, threading.Lock()

    def __call__(self, *values):
        line = self.separator.join(str(value) for value in values) + '\n'
        with self.lock:
            self.handle.write(line)

    def close(self):
        with self.lock:
            self.handle.close()


class World:
    def __init__(self, run, record=None):
        self.run = run
        self.state = api.load_json(os.path.join(run, 'state.json'))
        self.base = self.state['base']
        self.workspace = self.state['workspace']
        self.record = record

    def client(self, account):
        client = api.Client(self.base, self.record, cookie=account['cookie'])
        client.user_id = account['id']
        return client


# ---- sockets -------------------------------------------------------------------------------------------------

def _frame(opcode, data=b''):
    mask = os.urandom(4)
    return bytes([0x80 | opcode, 0x80 | len(data)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))


class Sockets:
    """User sockets (`/v1/ws/user`) held open on an event loop of their own thread; each reconnects when it closes."""

    def __init__(self, base, cookies, count):
        parsed = urllib.parse.urlparse(base)
        self.base, self.host, self.port = base, parsed.hostname, parsed.port
        self.cookies = [cookies[number % len(cookies)] for number in range(count)]
        self.ready = set()
        self.reconnects = 0
        self.waiting = {}  # socket number -> (frame type, threading.Event)
        self.loop = asyncio.new_event_loop()
        self.tasks = []
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()

    def open(self):
        async def start():
            self.tasks = [asyncio.create_task(self._hold(number)) for number in range(len(self.cookies))]
        asyncio.run_coroutine_threadsafe(start(), self.loop).result()

    def close(self):
        async def stop():
            for task in self.tasks:
                task.cancel()
            await asyncio.gather(*self.tasks, return_exceptions=True)
        asyncio.run_coroutine_threadsafe(stop(), self.loop).result()
        self.ready.clear()

    def expect(self, number, kind):
        """An event set when socket `number` next gets a frame of this type."""
        event = threading.Event()
        self.waiting[number] = (kind, event)
        return event

    async def _hold(self, number):
        first = True
        await asyncio.sleep(number * 0.01)
        while True:
            writer = None
            try:
                reader, writer = await asyncio.open_connection(self.host, self.port)
                writer.write((f'GET /v1/ws/user HTTP/1.1\r\nHost: {self.host}:{self.port}\r\nOrigin: {self.base}\r\n'
                              'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
                              f'Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n'
                              f'Cookie: {self.cookies[number]}\r\n\r\n').encode())
                head = await reader.readuntil(b'\r\n\r\n')
                if b' 101 ' in head.split(b'\r\n')[0]:
                    if not first:
                        self.reconnects += 1
                    first = False
                    await self._read(number, reader, writer)
            except (OSError, asyncio.IncompleteReadError, TimeoutError):
                pass
            finally:
                self.ready.discard(number)
                if writer:
                    writer.close()
            await asyncio.sleep(1)

    async def _read(self, number, reader, writer):
        async def exactly(count):
            return await asyncio.wait_for(reader.readexactly(count), 45)  # three missed heartbeats

        while True:
            first, second = await exactly(2)
            length = second & 127
            if length == 126:
                length = struct.unpack('>H', await exactly(2))[0]
            elif length == 127:
                length = struct.unpack('>Q', await exactly(8))[0]
            data = await exactly(length)
            opcode = first & 15
            if opcode == 8:
                return
            if opcode == 9:
                writer.write(_frame(10, data))
            elif opcode == 1:
                kind = json.loads(data).get('type')
                if kind == 'user.ready':
                    self.ready.add(number)
                wanted = self.waiting.get(number)
                if wanted and wanted[0] == kind:
                    wanted[1].set()


# ---- mixed ---------------------------------------------------------------------------------------------------

class Person:
    """One active person: an action every ten seconds."""

    ACTIONS = [('board', 15), ('list', 10), ('ticket', 20), ('search', 10), ('chat', 15), ('comment', 10),
               ('move', 8), ('doc_read', 7), ('doc_save', 4), ('upload', 1)]

    def __init__(self, world, account, number):
        self.world, self.client = world, world.client(account)
        self.rnd = random.Random(number)

    def step(self):
        getattr(self, self.rnd.choices([a for a, _ in self.ACTIONS], [w for _, w in self.ACTIONS])[0])()

    def project(self):
        state = self.world.state
        return self.rnd.choice(state['heavy'] if self.rnd.random() < 0.5 else state['light'])

    def ticket_id(self):
        project = self.rnd.choice(self.world.state['heavy'])
        return self.rnd.choice(project['tickets'])

    def board(self):
        self.client.call('GET', f"/v1/projects/{self.project()['id']}/board")

    def list(self):
        path = self.rnd.choice(['inbox', 'space', 'favorites', 'work?scope=WORKSPACE&lens=ASSIGNED', 'docs/tree'])
        self.client.call('GET', f'/v1/workspaces/{self.world.workspace}/{path}')

    def ticket(self):
        found = self.ticket_id()
        for path in (f'/v1/tickets/{found}', f'/v1/tickets/{found}/comments', f'/v1/tickets/{found}/activity'):
            self.client.call('GET', path)

    def search(self):
        word = self.rnd.choice(['fox', 'lazy', 'report', 'schema', 'ticket'])
        self.client.call('GET', f'/v1/workspaces/{self.world.workspace}/search?kind=all&q={word}')

    def chat(self):
        channel = self.rnd.choice(self.world.state['channels'])
        self.client.call('GET', f'/v1/conversations/{channel}/messages')
        self.client.call('POST', f'/v1/conversations/{channel}/messages', {'bodyMd': 'qa perf chat'})

    def comment(self):
        self.client.call('POST', f'/v1/tickets/{self.ticket_id()}/comments', {'bodyMd': 'qa perf comment'})

    def move(self):
        project = self.rnd.choice(self.world.state['heavy'])
        found = self.rnd.choice(project['tickets'])
        status, ticket = self.client.call('GET', f'/v1/tickets/{found}')
        if status == 200:
            target = self.rnd.choice([state for state in project['states'] if state != ticket['statusId']])
            self.client.call('POST', f'/v1/tickets/{found}/commands/move',
                             {'expectedRevision': ticket['revisionNo'], 'statusId': target})

    def doc_read(self):
        self.client.call('GET', f"/v1/docs/{self.rnd.choice(self.world.state['docs'])}")

    def doc_save(self):
        found = self.rnd.choice(self.world.state['docs'])
        status, doc = self.client.call('GET', f'/v1/docs/{found}')
        if status == 200:
            self.client.call('PUT', f'/v1/docs/{found}/content', {'expectedRevisionNo': doc['revisionNo'],
                             'title': doc['title'], 'contentMd': f'# qa\n\nsaved {uuid.uuid4().hex}\n'})

    def upload(self):
        status, made = self.client.call('POST', f'/v1/workspaces/{self.world.workspace}/files',
                                        {'filename': 'qa-perf.bin', 'byteSize': UPLOAD_BYTES})
        if status == 201:
            self.client.call('PUT', f"/v1/files/{made['id']}/content", os.urandom(UPLOAD_BYTES),
                             headers={'Content-Type': 'application/octet-stream'})


def every(period, stop, work, errors, offset=0.0):
    """`work()` at a fixed rate from `offset` on until `stop` is set; a failure of one call is counted, not fatal."""
    due = time.monotonic() + offset
    while not stop.wait(max(0.0, due - time.monotonic())):
        try:
            work()
        except Exception as error:  # noqa: BLE001 - the run goes on and the report names it
            errors(int(time.time()), 'generator.error', f'{type(error).__name__}: {str(error)[:200]}'.replace(',', ';'))
        due = max(due + period, time.monotonic())


class AgentWork:
    TOOLS = ['workspace_overview', 'board_get', 'ticket_list', 'ticket_update', 'search', 'doc_get', 'message_send']

    def __init__(self, world, account, number, out):
        self.world, self.out = world, out
        self.agent = api.Agent(world.client(account), world.record)
        self.rnd = random.Random(1000 + number)
        self.turn = number

    def step(self):
        name = self.TOOLS[self.turn % len(self.TOOLS)]
        self.turn += 1
        state, workspace = self.world.state, self.world.workspace
        project = self.rnd.choice(state['heavy'])
        if name == 'workspace_overview':
            arguments = {'workspaceId': workspace}
        elif name in ('board_get', 'ticket_list'):
            arguments = {'projectId': project['id']}
        elif name == 'ticket_update':
            ticket = self.rnd.choice(project['tickets'])
            _, failed, found = self.agent.tool('ticket_get', {'ticketId': ticket})
            if failed:
                return self.out(int(time.time()), 'mcp.tool_error', 'ticket_get')
            arguments = {'ticketId': ticket, 'expectedRevision': found['revisionNo'], 'title': f'qa agent {uuid.uuid4().hex[:8]}'}
        elif name == 'search':
            arguments = {'workspaceId': workspace, 'query': 'fox'}
        elif name == 'doc_get':
            arguments = {'docId': self.rnd.choice(state['docs'])}
        else:
            arguments = {'conversationId': self.rnd.choice(state['channels']),
                         'body': {'format': 'plain', 'value': 'qa perf agent'}}
        status, failed, answer = self.agent.tool(name, arguments)
        if failed and 'version_conflict' not in json.dumps(answer) and status != 429:
            self.out(int(time.time()), 'mcp.tool_error', f'{name} {status} {json.dumps(answer)[:200]}'.replace(',', ';'))


def mixed(world_run, warmup, steady):
    requests = Out(os.path.join(world_run, 'requests.tsv'), '\t')
    out = Out(os.path.join(world_run, 'load.csv'), ',')
    world = World(world_run, lambda ts, *rest: requests(f'{ts:.3f}', *rest))
    state = world.state
    members = state['members']
    # The last two members only receive the notification probe; nobody else in the run writes to them.
    probes, others = members[-2:], members[:-2]
    active = others[:min(30, len(others))]
    everyone = [state['owner'], *members]
    count = state['size']['sockets']
    cookies = [account['cookie'] for account in [*probes, *everyone]]
    sockets = Sockets(world.base, cookies, count)
    stop = threading.Event()
    threads = []

    def start(work, period, offset):
        thread = threading.Thread(target=every, args=(period, stop, work, out, offset), daemon=True)
        thread.start()
        threads.append(thread)

    agents = [AgentWork(world, others[number % len(others)], number, out) for number in range(5)]
    sockets.open()
    for number, account in enumerate(active):
        start(Person(world, account, number).step, 10, 10 * number / len(active))
    for number, agent in enumerate(agents):
        start(agent.step, 1.0, number / 5)

    hook_client = api.Client(world.base, world.record)
    hooks = iter(range(10 ** 9))
    start(lambda: hook_client.call('POST', f"/v1/hooks/{state['hooks'][next(hooks) % len(state['hooks'])]}",
                                   {'text': 'qa perf webhook'}), 2.0, 0.5)

    owner = world.client(state['owner'])
    probe_ticket = owner.call('POST', f"/v1/projects/{state['heavy'][0]['id']}/tickets",
                              {'title': 'qa perf notification probe', 'hierarchyKind': 'TASK'}, expect=201)[1]
    probe = {'revision': probe_ticket['revisionNo'], 'turn': 0}

    def notify():
        number = probe['turn'] % 2
        probe['turn'] += 1
        arrived = sockets.expect(number, 'inbox.changed')
        started = time.monotonic()
        status, body = owner.call('PATCH', f"/v1/tickets/{probe_ticket['id']}",
                                  {'expectedRevision': probe['revision'], 'assigneeId': probes[number]['id']})
        if status != 200:
            return
        probe['revision'] = body['revisionNo']
        if arrived.wait(30):
            out(int(time.time()), 'notify.ms', round((time.monotonic() - started) * 1000))
        else:
            out(int(time.time()), 'notify.lost', 1)

    start(notify, 10, 5)

    def sample():
        now = int(time.time())
        out(now, 'sockets.open', len(sockets.ready))
        out(now, 'sockets.reconnects', sockets.reconnects)
        out.handle.flush()

    start(sample, 5, 4)
    time.sleep(warmup + steady)
    stop.set()
    for thread in threads:
        thread.join(65)
    sockets.close()
    requests.close()
    out.close()


# ---- burst and abuse -----------------------------------------------------------------------------------------

def _latency(samples):
    ordered = sorted(samples)
    if not ordered:
        return {'n': 0}
    return {'n': len(ordered), **{name: round(logs.percentile(ordered, q), 1) for name, q in (('p50', .5), ('p95', .95), ('p99', .99))}}


def _writer(base, cookie, ticket, revision, seconds, start, answers):
    """One process that saves the title of its own Ticket again and again, without a pause."""
    client = api.Client(base, cookie=cookie)
    times, errors = [], {}
    client.call('GET', '/v1/me')
    answers.put('ready')
    start.wait()
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        began = time.monotonic()
        status, body = client.call('PATCH', f'/v1/tickets/{ticket}', {'expectedRevision': revision, 'title': f'qa {uuid.uuid4().hex[:8]}'})
        if status == 200:
            revision = body['revisionNo']
            times.append((time.monotonic() - began) * 1000)
        else:
            errors[status] = errors.get(status, 0) + 1
            status, body = client.call('GET', f'/v1/tickets/{ticket}')
            if status == 200:
                revision = body['revisionNo']
    answers.put((times, errors))


def _writers(world, accounts, projects, seconds):
    """One process for each of `accounts` (the same one many times: one person), each with a Ticket of its own."""
    owner = world.client(world.state['owner'])
    team = world.state['team']
    made = [owner.call('POST', f'/v1/workspaces/{world.workspace}/projects',
                       {'name': f'qa-perf-burst-{uuid.uuid4().hex[:8]}', 'teamIds': [team],
                        'ticketPrefix': 'B' + ''.join(chr(65 + byte % 26) for byte in uuid.uuid4().bytes[:6])},
                       expect=201)[1]['id'] for _ in range(projects)]
    for project in made:
        owner.call('PUT', f'/v1/projects/{project}/teams/{team}/participation', {'role': 'EDITOR'}, expect=204)
    start, answers, processes = multiprocessing.Event(), multiprocessing.Queue(), []
    for number, account in enumerate(accounts):
        ticket = owner.call('POST', f'/v1/projects/{made[number % projects]}/tickets',
                            {'title': 'qa burst', 'hierarchyKind': 'TASK'}, expect=201)[1]
        process = multiprocessing.Process(target=_writer, args=(world.base, account['cookie'],
                                          ticket['id'], ticket['revisionNo'], seconds, start, answers))
        process.start()
        processes.append(process)
        assert answers.get(timeout=60) == 'ready'
    return start, answers, processes


def burst(run, writers, projects, seconds):
    world = World(run)
    # So many people: one account would take turns with itself (PFI-230).
    start, answers, processes = _writers(world, world.state['members'][:writers], projects, seconds)
    start.set()
    found = [answers.get(timeout=seconds + 120) for _ in processes]
    for process in processes:
        process.join()
    errors = {}
    for _, more in found:
        for status, count in more.items():
            errors[status] = errors.get(status, 0) + count
    times = [value for some, _ in found for value in some]
    return {'writers': writers, 'projects': projects, 'seconds': seconds, 'writesPerSecond': round(len(times) / seconds, 1),
            'latencyMs': _latency(times), 'errors': errors, 'load1': os.getloadavg()[0]}


def _victim(client, workspace, seconds):
    times, errors = [], {}
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        for path in ('/v1/me', f'/v1/workspaces/{workspace}/inbox'):
            began = time.monotonic()
            status, _ = client.call('GET', path)
            times.append((time.monotonic() - began) * 1000)
            if status != 200:
                errors[status] = errors.get(status, 0) + 1
        time.sleep(0.05)
    return {'latencyMs': _latency(times), 'errors': errors}


def _readers(base, cookie, paths, count, stop, answers):
    """A process of `count` threads that read `paths` again and again."""
    statuses, lock = {}, threading.Lock()

    def read(number):
        client = api.Client(base, cookie=cookie)
        turn = number
        while not stop.is_set():
            status, _ = client.call('GET', paths[turn % len(paths)])
            turn += 1
            with lock:
                statuses[status] = statuses.get(status, 0) + 1

    threads = [threading.Thread(target=read, args=(number,)) for number in range(count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    answers.put(statuses)


def abuse(run, seconds):
    world = World(run)
    state = world.state
    abuser, victim = state['members'][0], world.client(state['members'][1])
    alone = _victim(victim, world.workspace, seconds)
    paths = [f"/v1/projects/{state['heavy'][0]['id']}/board", f'/v1/workspaces/{world.workspace}/docs/tree']
    stop, answers = multiprocessing.Event(), multiprocessing.Queue()
    reader = multiprocessing.Process(target=_readers, args=(world.base, abuser['cookie'], paths, 64, stop, answers))
    start, written, writers = _writers(world, [abuser] * 20, 1, seconds + 2)
    reader.start()
    start.set()
    time.sleep(1)
    loaded = _victim(victim, world.workspace, seconds)
    stop.set()
    reads = answers.get(timeout=300)
    write_results = [written.get(timeout=300) for _ in writers]
    for process in [reader, *writers]:
        process.join()
    bad = loaded['latencyMs'].get('p95', 1e9) > 200 or any(status >= 500 or status == 0 for status in [*loaded['errors'], *reads])
    return {'alone': alone, 'whileAbused': loaded, 'abuserReads': reads,
            'abuserWrites': sum(len(times) for times, _ in write_results), 'load1': os.getloadavg()[0],
            'verdict': 'FAIL' if bad else 'PASS (another person: p95 <= 200 ms and no 5xx)'}


# ---- faults --------------------------------------------------------------------------------------------------

def _compose(run, *arguments, capture=False):
    done = subprocess.run([os.path.join(HERE, 'stack.sh'), 'dc', run, *arguments], check=True, capture_output=capture, text=True)
    return done.stdout


def _until(limit, check):
    """Seconds until `check()` is true, or None after `limit` seconds. Polls the server's state; it decides nothing by time
    but the limit the rule itself states."""
    began = time.monotonic()
    while True:
        if check():
            return time.monotonic() - began
        if time.monotonic() - began > limit:
            return None
        time.sleep(1)


class Traffic:
    """While a fault is on: comments that must not be lost once acknowledged, a read, a search and a download."""

    def __init__(self, world):
        self.world = world
        self.client = world.client(world.state['owner'])
        self.ticket = self.client.call('POST', f"/v1/projects/{world.state['heavy'][0]['id']}/tickets",
                                       {'title': 'qa perf fault ticket', 'hierarchyKind': 'TASK'}, expect=201)[1]['id']
        made = self.client.call('POST', f'/v1/workspaces/{world.workspace}/files', {'filename': 'qa.txt', 'byteSize': 2}, expect=201)[1]
        self.client.call('PUT', f"/v1/files/{made['id']}/content", b'qa', expect=200, headers={'Content-Type': 'application/octet-stream'})
        self.file = self.client.call('POST', f'/v1/tickets/{self.ticket}/comments', {'bodyMd': 'qa file', 'fileIds': [made['id']]}, expect=201)[1]
        self.acked, self.seen = set(), []

    def probe(self, name, method, path, body=None):
        status, answer = self.client.call(method, path, body)
        code = answer.get('code') if isinstance(answer, dict) else None
        self.seen.append((name, status, code))
        return status, answer

    def once(self):
        marker = f'qa fault {uuid.uuid4().hex}'
        status, _ = self.probe('write', 'POST', f'/v1/tickets/{self.ticket}/comments', {'bodyMd': marker})
        if status == 201:
            self.acked.add(marker)
        self.probe('read', 'GET', f'/v1/tickets/{self.ticket}')
        self.probe('search', 'GET', f'/v1/workspaces/{self.world.workspace}/search?kind=all&q=fox')
        attachment = self.file.get('attachments') or []
        if attachment:
            self.probe('file', 'GET', f"/v1/attachments/{attachment[0]['id']}/content")

    def during(self, seconds):
        self.seen = []
        end = time.monotonic() + seconds
        while True:
            self.once()
            if time.monotonic() >= end:
                return
            time.sleep(1)

    def healthy(self):
        self.seen = []
        self.once()
        return all(status < 400 for _, status, _ in self.seen)

    def missing(self):
        comments = self.client.get(f'/v1/tickets/{self.ticket}/comments')
        items = comments['items'] if isinstance(comments, dict) else comments
        return self.acked - {item['bodyMd'] for item in items}


def faults(run, outage):
    world = World(run)
    out = Out(os.path.join(run, 'faults.csv'), ',')
    state = world.state

    def result(fault, check, passed, detail=''):
        out(int(time.time()), fault, check, 'PASS' if passed else 'FAIL', str(detail).replace(',', ';').replace('\n', ' '))
        print(fault, check, 'PASS' if passed else 'FAIL', detail, flush=True)

    cookies = [account['cookie'] for account in [state['owner'], *state['members']]]
    count = state['size']['sockets']
    sockets = Sockets(world.base, cookies, count)
    sockets.open()
    if _until(120, lambda: len(sockets.ready) == count) is None:
        raise SystemExit(f'only {len(sockets.ready)} of {count} sockets became ready before the faults')
    traffic = Traffic(world)
    queued = lambda: int(_compose(run, 'exec', '-T', 'postgres', 'psql', '-U', 'penfii', '-d', 'penfii', '-qAtc',
                                  # Work that is due (or already tried): an upload cleanup set for a later time is not a backlog.
                                  "SELECT (SELECT count(*) FROM penfii.consumer_receipts WHERE state IN ('PENDING','RUNNING')"
                                  ' AND (available_at <= now() OR attempts > 0))'
                                  ' + (SELECT count(*) FROM penfii.outbox WHERE dispatched_at IS NULL AND available_at <= now())',
                                  capture=True))
    window = lambda name, start: out(int(time.time()), name, 'window', 'INFO', f'{int(start)} {int(time.time()) + 1}')

    # core-api restart: every socket is back within 60 s and no acknowledged write is lost.
    start = time.time()
    traffic.during(2)
    before = sockets.reconnects
    restart = threading.Thread(target=_compose, args=(run, 'restart', 'core-api'))
    restart.start()
    dropped = _until(60, lambda: sockets.reconnects > before or len(sockets.ready) < count)
    while restart.is_alive():
        traffic.once()
        restart.join(1)
    back = _until(60, lambda: len(sockets.ready) == count and sockets.reconnects >= before + count)
    took = time.time() - start
    result('core-api restart', 'all sockets ready again within 60 s', dropped is not None and back is not None and took <= 62,
           f'{len(sockets.ready)}/{count} ready after {took:.0f} s')
    _until(60, traffic.healthy)
    lost = traffic.missing()
    result('core-api restart', 'no acknowledged write lost', not lost, f'{len(traffic.acked)} acknowledged; {len(lost)} missing')
    window('core-api', start)

    # PostgreSQL restart: 503 db_unavailable meanwhile, normal within 60 s.
    start = time.time()
    _compose(run, 'stop', 'postgres')
    traffic.during(10)
    wrong = sorted({(name, status, code) for name, status, code in traffic.seen if status != 503 or code != 'db_unavailable'})
    result('postgres restart', '503 db_unavailable while it is down', not wrong, wrong)
    _compose(run, 'start', 'postgres')
    healed = _until(60, traffic.healthy)
    result('postgres restart', 'normal within 60 s', healed is not None, healed and f'{healed:.0f} s')
    lost = traffic.missing()
    result('postgres restart', 'no acknowledged write lost', not lost, f'{len(lost)} missing')
    window('postgres', start)

    # OpenSearch stopped: writes succeed, search answers 503, the backlog drains within 10 minutes.
    start = time.time()
    _compose(run, 'stop', 'opensearch')
    traffic.during(outage)
    writes = {status for name, status, _ in traffic.seen if name in ('write', 'read')}
    searches = {status for name, status, _ in traffic.seen if name == 'search'}
    result('opensearch stop', 'writes and reads succeed', writes <= {200, 201}, sorted(writes))
    result('opensearch stop', 'search answers 503', searches == {503}, sorted(searches))
    _compose(run, 'start', 'opensearch')
    drained = _until(600, lambda: queued() == 0 and traffic.healthy())
    result('opensearch stop', 'backlog gone within 10 min', drained is not None, f'{queued()} left' if drained is None else f'{drained:.0f} s')
    window('opensearch', start)

    # MinIO stopped: only the file routes fail.
    start = time.time()
    _compose(run, 'stop', 'minio')
    traffic.during(outage)
    others = sorted({(name, status) for name, status, _ in traffic.seen if name != 'file' and status >= 400})
    files = {status for name, status, _ in traffic.seen if name == 'file'}
    result('minio stop', 'only file routes fail', not others and bool(files) and all(status >= 500 for status in files),
           f'file {sorted(files)}; other failures {others}')
    _compose(run, 'start', 'minio')
    healed = _until(60, traffic.healthy)
    result('minio stop', 'files work again', healed is not None, healed and f'{healed:.0f} s')
    window('minio', start)
    sockets.close()
    out.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scenario', choices=['mixed', 'burst', 'abuse', 'faults'], required=True)
    parser.add_argument('--run', required=True)
    parser.add_argument('--warmup', type=int, default=900)
    parser.add_argument('--steady', type=int, default=7200)
    parser.add_argument('--writers', type=int, default=20)
    parser.add_argument('--projects', type=int, default=1)
    parser.add_argument('--seconds', type=int)
    parser.add_argument('--outage', type=int, default=300)
    arguments = parser.parse_args()
    if arguments.scenario == 'mixed':
        mixed(arguments.run, arguments.warmup, arguments.steady)
    elif arguments.scenario == 'faults':
        faults(arguments.run, arguments.outage)
    else:
        found = (burst(arguments.run, arguments.writers, arguments.projects, arguments.seconds or 30)
                 if arguments.scenario == 'burst' else abuse(arguments.run, arguments.seconds or 60))
        api.save_json(os.path.join(arguments.run, f'{arguments.scenario}.json'), found)
        print(json.dumps(found, indent=1))
