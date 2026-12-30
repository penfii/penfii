#!/usr/bin/env python3
"""The write performance gate: a candidate build against the published v0.7.2, on data made with v0.7.2.

  python3 -I scripts/perf/gate.py --candidate commit:HEAD
  python3 -I scripts/perf/gate.py --candidate images:CORE_API,WEB,OPENSEARCH     # images already in the local store
  python3 -I scripts/perf/gate.py --candidate release:0.8.0
  python3 -I scripts/perf/gate.py --candidate B=commit:1e330cd0 --candidate C=commit:22f97e76 --cases same,many

What it guarantees, when it passes and how to run an experiment with it: "Performance gate" in docs/development.md.
Exit code: 0 PASS, 1 FAIL or INVALID, 2 not run. Standard library, git and Docker only; it needs no file outside the
checkout and downloads the baseline's install ZIP and images.
"""
import argparse
import hashlib
import json
import multiprocessing
import os
import queue
import random
import re
import shutil
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import api  # noqa: E402

# ---- the rules ----------------------------------------------------------------------------------------------------

BASELINE = 'release:0.7.2'
# The published install ZIPs whose bytes are pinned here; other releases are checked against their own SHA256SUMS.
ZIP_SHA256 = {'0.7.2': '0cbe89832c31800a39804b9e4426544e8846501cb2de7e173eae0125edbb6f6a'}
RATIO = 0.90          # candidate median writes/s / baseline median, every case
SPREAD = 1.3          # a build whose best run is more than this times its worst makes the bundle invalid
ROUNDS = 6            # runs of each build and case
SECONDS = 30          # counted, after WARM
WARM = 5
LOAD1_MAX = 2.5       # at the start of a bundle
BUNDLES = 3           # per candidate
IDLE_CPU = 0.25       # CPUs all containers of an --idle-project may use together
BUNDLE_AGE = 24 * 3600
CASES = {             # name: (writers, Projects): every writer is a person of their own and edits one Ticket
    'one': (1, 1),
    'many': (20, 20),
    'same': (20, 1),
}
CASE_NAMES = {'one': 'one person writing without a pause', 'many': '20 accounts, 20 Projects',
              'same': '20 accounts, one Project'}


def schedule(builds, cases, rounds=ROUNDS, reverse=False):
    """(round, case, build) in the order of measurement: the builds take turns, and the one that goes first changes
    every round. `reverse` starts with the other end."""
    order = list(reversed(builds)) if reverse else list(builds)
    return [(number, case, build)
            for number in range(1, rounds + 1)
            for case in cases
            for build in (order if number % 2 else order[::-1])]


def judge(runs, baseline, candidate, cases, rounds=ROUNDS):
    """('PASS' | 'FAIL' | 'INVALID', rows) of one candidate. `runs`: dicts with build, case, rps and errors.
    INVALID (nothing can be concluded) goes before FAIL."""
    rows, invalid, failed = [], False, False
    for case in cases:
        row = {'case': case, 'reasons': []}
        for side, build in (('baseline', baseline), ('candidate', candidate)):
            found = [run for run in runs if run['build'] == build and run['case'] == case]
            values = [run['rps'] for run in found]
            row[side] = {'values': values, 'median': statistics.median(values) if values else 0,
                         'errors': sum(sum(run['errors'].values()) for run in found)}
            if len(values) < rounds:
                invalid = True
                row['reasons'].append(f'{side}: {len(values)} of {rounds} runs')
            elif min(values) <= 0 or max(values) / min(values) > SPREAD:
                invalid = True
                row['reasons'].append(f'{side}: max/min over {SPREAD} ({min(values)}..{max(values)} writes/s)')
        base, new = row['baseline'], row['candidate']
        row['ratio'] = new['median'] / base['median'] if base['median'] else 0
        if base['errors']:
            invalid = True
            row['reasons'].append(f'baseline: {base["errors"]} errors')
        if new['errors']:
            failed = True
            row['reasons'].append(f'candidate: {new["errors"]} errors')
        if row['ratio'] < RATIO:
            failed = True
            row['reasons'].append(f'median ratio {row["ratio"]:.3f} under {RATIO}')
        rows.append(row)
    return 'INVALID' if invalid else 'FAIL' if failed else 'PASS', rows


def worst(outcomes):
    return next(found for found in ('INVALID', 'FAIL', 'PASS') if found in outcomes)


def refused(started, now):
    """Why no further bundle may be measured for a candidate whose bundles started at `started`, or None."""
    if len(started) >= BUNDLES:
        return f'{len(started)} bundles were already measured for this candidate (the limit is {BUNDLES})'
    if started and now - min(started) > BUNDLE_AGE:
        return 'a day has passed since the first bundle of this candidate'
    return None


def decide(measure, started, now=time.time):
    """The bundles of one invocation: one, and one more with the order reversed when it did not pass. `measure(reverse)`
    returns an outcome; `started` (the earlier bundles' times) is added to. Returns the outcomes, the last one counts."""
    outcomes = []
    for reverse in (False, True):
        if refused(started, now()):
            break
        started.append(now())
        outcomes.append(measure(reverse))
        if outcomes[-1] == 'PASS':
            break
    return outcomes


# ---- the load -----------------------------------------------------------------------------------------------------

def writer(base, cookie, ticket, seconds, warm, ready, start, out):
    """One person saving the title of one Ticket without a pause, over one connection."""
    errors = {}
    try:
        client = api.Client(base, cookie=cookie)
        revision = client.get(f'/v1/tickets/{ticket}')['revisionNo']

        def save():
            return client.call('PATCH', f'/v1/tickets/{ticket}',
                               {'expectedRevision': revision, 'title': f'qa {uuid.uuid4().hex[:8]}'})

        status, body = save()   # this account can write this Ticket, before any clock starts
        if status != 200:
            raise RuntimeError(f'the first PATCH answered {status}: {str(body)[:200]}')
        revision = body['revisionNo']
        ready.put(None)
        start.wait()
        began, counted = time.perf_counter(), 0
        while (sent := time.perf_counter()) - began < warm + seconds:
            status, body = save()
            if status == 200:
                revision = body['revisionNo']
                if sent - began >= warm:
                    counted += 1
            else:
                errors[str(status)] = errors.get(str(status), 0) + 1
                revision = client.get(f'/v1/tickets/{ticket}')['revisionNo']
        out.put((counted, errors))
    except BaseException as error:  # a writer that stops must not look like a slow build
        errors[f'writer stopped: {type(error).__name__}: {str(error)[:200]}'] = 1
        ready.put(None)
        out.put((0, errors))


def drive(base, writers, seconds, warm):
    """(writes per second, errors) of the writers, each a (cookie, ticket id), in processes of their own."""
    ready, out, start = multiprocessing.Queue(), multiprocessing.Queue(), multiprocessing.Event()
    processes = [multiprocessing.Process(target=writer, args=(base, *each, seconds, warm, ready, start, out), daemon=True)
                 for each in writers]
    try:
        for process in processes:
            process.start()
        for _ in processes:
            ready.get(timeout=120)
        start.set()
        results = [out.get(timeout=warm + seconds + 120) for _ in processes]
        for process in processes:
            process.join(30)
    except queue.Empty:
        return 0, {'a writer did not answer': 1}
    finally:
        for process in processes:
            if process.is_alive():
                process.kill()
    errors = {}
    for _, found in results:
        for key, count in found.items():
            errors[key] = errors.get(key, 0) + count
    return round(sum(counted for counted, _ in results) / seconds, 1), errors


# ---- the machine --------------------------------------------------------------------------------------------------

def sh(args, log=None, check=True, **more):
    if log:
        with open(log, 'ab') as handle:
            return subprocess.run(args, check=check, stdout=handle, stderr=subprocess.STDOUT, **more)
    done = subprocess.run(args, capture_output=True, text=True, **more)
    if check and done.returncode:
        raise RuntimeError(f'{" ".join(args[:6])}... exited {done.returncode}: {done.stderr[-600:]}')
    return done


def cpu_list(text):
    found = []
    for part in text.strip().split(','):
        low, _, high = part.partition('-')
        found += range(int(low), int(high or low) + 1)
    return found


def cpu_sets(groups, available):
    """(server CPUs, load CPUs): the first two L3 groups, or the two halves of a machine with one."""
    groups = sorted({tuple(group) for group in groups})
    if len(groups) < 2:
        half = len(available) // 2
        groups = [tuple(available[:half]), tuple(available[half:])]
    return list(groups[0]), list(groups[1])


def l3_groups(available):
    found = []
    for cpu in available:
        path = f'/sys/devices/system/cpu/cpu{cpu}/cache/index3/shared_cpu_list'
        if os.path.exists(path):
            found.append(cpu_list(open(path).read()))
    return found


def read(path, default=None):
    try:
        with open(path) as handle:
            return handle.read().strip()
    except OSError:
        return default


class Sensors(threading.Thread):
    """Clock of the server and load CPUs and the CPU temperature, once a second while a run is measured."""

    def __init__(self, server, load):
        super().__init__(daemon=True)
        self.cpus = {'serverMHz': server, 'loadMHz': load}
        self.found = {'serverMHz': [], 'loadMHz': [], 'celsius': []}
        self.done = threading.Event()
        hwmon = '/sys/class/hwmon'
        self.heat = next((f'{hwmon}/{name}/temp1_input' for name in (os.listdir(hwmon) if os.path.isdir(hwmon) else [])
                          if read(f'{hwmon}/{name}/name') in ('k10temp', 'coretemp', 'zenpower')), None)

    def run(self):
        while not self.done.wait(1):
            for key, cpus in self.cpus.items():
                values = [int(value) for cpu in cpus
                          if (value := read(f'/sys/devices/system/cpu/cpu{cpu}/cpufreq/scaling_cur_freq'))]
                if values:
                    self.found[key].append(sum(values) / len(values) / 1000)
            if self.heat and (value := read(self.heat)):
                self.found['celsius'].append(int(value) / 1000)

    def stop(self):
        self.done.set()
        self.join()
        return {key: [round(min(values)), round(statistics.median(values)), round(max(values))]
                for key, values in self.found.items() if values}


TEST_CONTAINER = re.compile(r'penfii|^v\d{3}-|e2e|perf|test|smoke', re.IGNORECASE)


def containers():
    """(name, Compose project) of every running container."""
    lines = sh(['docker', 'ps', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}']).stdout.splitlines()
    return [tuple(line.partition('\t')[::2]) for line in lines if line]


def foreign(project, idle=()):
    """Running containers that look like another test's; those of an idle project are watched instead."""
    return [name for name, of in containers()
            if TEST_CONTAINER.search(name) and not name.startswith(project + '-') and of not in idle]


def idle_cpu(idle):
    """CPUs in use by each idle project's containers together, one sample."""
    found = {project: 0.0 for project in idle}
    names = {name: of for name, of in containers() if of in found}
    if names:
        for line in sh(['docker', 'stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}', *names]).stdout.splitlines():
            name, _, percent = line.partition('\t')
            found[names[name]] += float(percent.rstrip('%')) / 100
    return {project: round(value, 3) for project, value in found.items()}


def not_idle(used):
    return [f'idle project {project} uses {value:.2f} CPU (at most {IDLE_CPU})' for project, value in used.items() if value > IDLE_CPU]


def guard(project, idle=()):
    problems = []
    if os.getloadavg()[0] >= LOAD1_MAX:
        problems.append(f'load1 is {os.getloadavg()[0]:.1f} (it must be under {LOAD1_MAX})')
    if others := foreign(project, idle):
        problems.append(f'test containers are running: {", ".join(others[:8])}')
    problems += not_idle(idle_cpu(idle))
    available = next(int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemAvailable')) / 2 ** 20
    if available < 8:
        problems.append(f'{available:.0f} GB of memory available (needs 8)')
    if (free := shutil.disk_usage(ROOT).free / 2 ** 30) < 30:
        problems.append(f'{free:.0f} GB of disk free (needs 30)')
    return problems


# ---- the builds and the stack -------------------------------------------------------------------------------------

def parse_candidate(text):
    name, separator, spec = text.partition('=')
    if not separator or ':' in name:
        name, spec = '', text
    kind, _, value = spec.partition(':')
    if kind not in ('commit', 'images', 'release') or not value or (kind == 'images' and len(value.split(',')) != 3):
        raise SystemExit(f'--candidate is [NAME=]commit:REV, images:CORE_API,WEB,OPENSEARCH or release:X.Y.Z, not {text!r}')
    name = name or re.sub(r'[^a-z0-9]+', '-', spec.lower()).strip('-')[:40]
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]*', name) or name == 'base':
        raise SystemExit(f'a candidate name is letters, digits and "-", and not "base": {name!r}')
    return name, spec


def release_files(version, cache):
    """The unpacked published install ZIP of a release."""
    target = os.path.join(cache, f'release-{version}')
    name = f'penfii-v{version}-docker.zip'
    url = f'https://github.com/penfii/penfii/releases/download/v{version}'
    os.makedirs(target, exist_ok=True)
    path = os.path.join(target, name)
    expected = ZIP_SHA256.get(version)
    if not expected:
        sums = urllib.request.urlopen(f'{url}/SHA256SUMS', timeout=60).read().decode()
        expected = next(line.split()[0] for line in sums.splitlines() if line.split()[1:] == [name])
    if not os.path.exists(path):
        urllib.request.urlretrieve(f'{url}/{name}', path + '.part')
        os.replace(path + '.part', path)
    found = hashlib.sha256(open(path, 'rb').read()).hexdigest()
    if found != expected:
        raise RuntimeError(f'{name} has the digest {found}, expected {expected}')
    with zipfile.ZipFile(path) as archive:
        for entry in archive.infolist():
            made = archive.extract(entry, target)
            if (mode := (entry.external_attr >> 16) & 0o777) and not entry.is_dir():
                os.chmod(made, mode)
    return os.path.join(target, 'penfii')


def build_of(name, spec, out, cache):
    """What the stack needs of one build: its Compose directory and, unless the compose file names them, its images."""
    kind, _, value = spec.partition(':')
    if kind == 'release':
        return {'name': name, 'spec': spec, 'compose': release_files(value, cache), 'images': None}
    if kind == 'images':
        core, web, search = value.split(',')
        return {'name': name, 'spec': spec, 'compose': os.path.join(ROOT, 'docker'),
                'images': {'core-api': core, 'web': web, 'opensearch': search}}
    sha = sh(['git', '-C', ROOT, 'rev-parse', '--verify', '--short=12', f'{value}^{{commit}}']).stdout.strip()
    source = os.path.join(cache, f'src-{sha}')
    if not os.path.isdir(source):
        os.makedirs(source + '.part', exist_ok=True)
        archive = subprocess.Popen(['git', '-C', ROOT, 'archive', sha], stdout=subprocess.PIPE)
        sh(['tar', '-x', '-C', source + '.part'], stdin=archive.stdout)
        if archive.wait():
            raise RuntimeError(f'git archive {sha} failed')
        os.rename(source + '.part', source)
    images = {}
    for image, context, dockerfile in (('core-api', source, 'docker/server/Dockerfile'), ('web', source, 'docker/web/Dockerfile'),
                                       ('opensearch', f'{source}/docker/opensearch', 'docker/opensearch/Dockerfile')):
        images[image] = f'penfii-perf-gate-{image}:{sha}'
        if sh(['docker', 'image', 'inspect', images[image]], check=False).returncode:
            print(f'building {images[image]}', flush=True)
            sh(['docker', 'build', '-t', images[image], '--label', f'org.opencontainers.image.revision={sha}',
                '-f', f'{source}/{dockerfile}', context], log=f'{out}/build.log')
    return {'name': name, 'spec': spec, 'compose': f'{source}/docker', 'images': images, 'commit': sha}


def override(build, server_cpus, port, environment):
    """The Compose file added to a build's own: the same CPUs, ports and networks for every build."""
    cpus = ','.join(map(str, server_cpus))
    images = build['images'] or {}
    core = images.get('core-api')
    services = {'postgres': None, 'opensearch': images.get('opensearch'), 'minio': None, 'minio-setup': None,
                'core-api': core, 'db-setup': core, 'admin-cli': core, 'web': images.get('web')}
    lines = ['services:']
    for service, image in services.items():
        lines.append(f'  {service}:\n    cpuset: "{cpus}"')
        if image:
            lines.append(f'    image: "{image}"')
        if service == 'web':
            lines.append(f'    ports: !override ["127.0.0.1:{port}:8080"]')
        if service == 'core-api' and environment:
            lines.append('    environment:\n' + '\n'.join(f'      {key}: {json.dumps(value)}' for key, value in environment.items()))
    lines.append('networks:\n  frontend:\n    ipam: !override\n      config: [{subnet: "172.29.232.0/24"}]\n'
                 '  data:\n    ipam:\n      config: [{subnet: "172.29.233.0/26"}]')
    return '\n'.join(lines) + '\n'


def settings(port):
    """The .env of the run: one set for every build, since they read the same data."""
    secret = lambda: uuid.uuid4().hex + uuid.uuid4().hex[:8]
    values = {name: secret() for name in (
        'POSTGRES_PASSWORD', 'PENFII_DB_OWNER_PASSWORD', 'PENFII_DB_RUNTIME_PASSWORD', 'PENFII_S3_ACCESS_KEY',
        'PENFII_S3_SECRET_KEY', 'PENFII_S3_APP_ACCESS_KEY', 'PENFII_S3_APP_SECRET_KEY')}
    values.update(
        PENFII_HTTP_PORT=str(port), PENFII_PUBLIC_URL=f'http://127.0.0.1:{port}', PENFII_HTTP_BIND='127.0.0.1',
        PENFII_FRONTEND_SUBNET='172.29.232.0/24', PENFII_SESSION_TTL_SECONDS='172800',
        PENFII_MESSAGE_BODY_MAX_BYTES='65536', PENFII_INVITE_TTL_SECONDS='604800', PENFII_FILE_MAX_BYTES='104857600',
        PENFII_MESSAGE_FILE_MAX_COUNT='10', PENFII_MESSAGE_FILE_MAX_BYTES='209715200')
    return values


UNFINISHED = ("SELECT (SELECT count(*) FROM penfii.consumer_receipts WHERE state IN ('PENDING','RUNNING'))"
              " + (SELECT count(*) FROM penfii.outbox WHERE dispatched_at IS NULL)")
RECORDED = ('server_version', 'shared_buffers', 'effective_cache_size', 'work_mem', 'max_connections', 'max_wal_size',
            'checkpoint_timeout', 'synchronous_commit', 'fsync', 'wal_level', 'autovacuum')
# Wait events only: no statement text or parameter is read.
WAITS = ("SELECT coalesce(wait_event_type,'CPU'), coalesce(wait_event,''), count(*) FROM pg_stat_activity "
         "WHERE datname = 'penfii' AND state = 'active' AND pid <> pg_backend_pid() GROUP BY 1, 2 \\watch i=0.1 c={count}\n")


class Stack:
    """The one Compose project of the gate. Every run: an empty project, a copy of a data set, start."""

    def __init__(self, project, work, env, server_cpus, log):
        self.project, self.work, self.env, self.server_cpus, self.log = project, work, env, server_cpus, log
        self.build = None
        self.environment = {}

    def use(self, build, environment=None):
        self.build = build
        directory = os.path.join(self.work, f'compose-{build["name"]}')
        os.makedirs(directory, mode=0o700, exist_ok=True)
        values = {}
        for line in (read(os.path.join(build['compose'], '.env.example'), '') or '').splitlines():
            if re.match(r'[A-Z]', line):
                key, _, value = line.partition('=')
                values[key] = value
        values.update(self.env)
        if left := [key for key, value in values.items() if value == 'CHANGE_ME']:
            raise RuntimeError(f'no value for {", ".join(left)} of {build["spec"]}')
        with os.fdopen(os.open(f'{directory}/env', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as handle:
            handle.write(''.join(f'{key}={value}\n' for key, value in values.items()))
        with open(f'{directory}/override.yaml', 'w') as handle:
            handle.write(override(build, self.server_cpus, self.env['PENFII_HTTP_PORT'], environment))
        self.environment = environment or {}
        self.files = ['--env-file', f'{directory}/env', '-f', f'{build["compose"]}/compose.yaml', '-f', f'{directory}/override.yaml']

    def command(self, *args):
        return ['docker', 'compose', '-p', self.project, '--project-directory', self.build['compose'], *self.files, *args]

    def dc(self, *args, quiet=True, **more):
        # The environment of this process must not reach Compose: a PENFII_* variable of the shell would win over .env.
        clean = {key: value for key, value in os.environ.items() if not key.startswith(('PENFII_', 'POSTGRES_', 'COMPOSE_'))}
        return sh(self.command(*args), log=self.log if quiet else None, env=clean, **more)

    def sql(self, text):
        return self.dc('exec', '-T', 'postgres', 'psql', '-U', 'penfii', '-d', 'penfii', '-At', '-c', text,
                       quiet=False, stdin=subprocess.DEVNULL).stdout.strip()

    def down(self):
        if self.build:
            self.dc('--profile', 'cli', 'down', '-v', '--remove-orphans', check=False)

    def start(self, data=None):
        self.down()
        self.dc('create', '--no-build')
        if data:
            self.copy(data, to_stack=True)
        self.dc('up', '-d', '--no-build', '--wait', '--wait-timeout', '900')

    def volumes(self):
        config = json.loads(self.dc('config', '--format', 'json', quiet=False).stdout)
        return ([value['name'] for value in config['volumes'].values()], config['services']['postgres']['image'])

    def copy(self, data, to_stack):
        volumes, image = self.volumes()
        for volume in volumes:
            kept = f'{data}-{volume.removeprefix(self.project + "_")}'
            source, target = (kept, volume) if to_stack else (volume, kept)
            if not to_stack:
                sh(['docker', 'volume', 'create', target])
            sh(['docker', 'run', '--rm', '--network', 'none', '-v', f'{source}:/from:ro', '-v', f'{target}:/to', '--entrypoint',
                'sh', image, '-c', 'find /to -mindepth 1 -delete; cp -a /from/. /to/'], log=self.log)

    def keep(self, data):
        """Stops the stack and copies its volumes to volumes named `data`-..."""
        self.dc('stop')
        self.copy(data, to_stack=False)
        self.down()

    def settle(self, limit=900):
        """Waits until nothing is left to deliver."""
        began = time.monotonic()
        while (left := int(self.sql(UNFINISHED))):
            if time.monotonic() - began > limit:
                raise RuntimeError(f'{left} deliveries are still pending after {limit} s')
            time.sleep(2)

    def busy(self):
        lines = sh(['docker', 'stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}']).stdout.splitlines()
        return sum(float(line.split()[1].rstrip('%')) for line in lines if line.startswith(self.project + '-'))

    def calm(self):
        for _ in range(30):
            if self.busy() < 20:
                return
            time.sleep(5)
        print(f'the stack still uses {self.busy():.0f} % of a CPU with nothing to deliver', flush=True)


def fixtures(client_of, state):
    """The Projects and Tickets the cases write to, made once with the baseline."""
    owner = client_of(state['owner']['cookie'])
    workspace, team = state['workspace'], state['team']
    people = state['members'][:max(writers for writers, _ in CASES.values())]
    found = {}
    for number, (case, (writers, projects)) in enumerate(CASES.items()):
        made = []
        for index in range(projects):
            prefix = 'G' + chr(65 + number) + chr(65 + index)
            project = owner.call('POST', f'/v1/workspaces/{workspace}/projects', {
                'name': f'qa-gate-{case}-{index:02d}', 'teamIds': [team], 'ticketPrefix': prefix}, expect=201)[1]['id']
            owner.call('PUT', f'/v1/projects/{project}/teams/{team}/participation', {'role': 'EDITOR'}, expect=204)
            made.append(project)
        found[case] = [(people[index]['cookie'], owner.call('POST', f'/v1/projects/{made[index % projects]}/tickets', {
            'title': 'qa gate', 'hierarchyKind': 'TASK'}, expect=201)[1]['id']) for index in range(writers)]
    return found


def seed(stack, work, golden, profile):
    """The baseline's data: seed.py through its API, then the cases' Projects. Returns the writers of each case."""
    stack.start()
    directory = os.path.join(work, 'seed')
    os.makedirs(directory, mode=0o700)
    password = 'Qa1-' + uuid.uuid4().hex
    for name, text in (('env', f'PENFII_PUBLIC_URL={stack.env["PENFII_PUBLIC_URL"]}\n'), ('password', password)):
        with os.fdopen(os.open(f'{directory}/{name}', os.O_WRONLY | os.O_CREAT, 0o600), 'w') as handle:
            handle.write(text)
    stack.dc('run', '--rm', '-T', 'admin-cli', 'bootstrap', '--email', 'qa-perf-owner@example.test', '--display-name',
             'QA perf owner', '--workspace-name', 'qa-perf', '--time-zone', 'Asia/Seoul', '--password-stdin',
             input=password.encode())
    sh([sys.executable, '-I', f'{HERE}/seed.py', '--profile', profile, '--run', directory], log=stack.log)
    state = api.load_json(f'{directory}/state.json')
    base = stack.env['PENFII_PUBLIC_URL']
    writers = fixtures(lambda cookie: api.Client(base, cookie=cookie), state)
    stack.settle()
    stack.sql('VACUUM ANALYZE')
    stack.sql('CHECKPOINT')
    stack.keep(golden)
    return writers


def prepare(stack, build, golden, data):
    """The baseline's data as `build` has it after its upgrade and with its queues empty; every run starts from it."""
    stack.use(build)
    stack.start(golden)
    stack.settle()
    stack.sql('VACUUM ANALYZE')
    stack.sql('CHECKPOINT')
    rows = stack.sql(f"SELECT name || '=' || current_setting(name) FROM pg_settings WHERE name IN {RECORDED}")
    found = {'database': dict(line.split('=', 1) for line in rows.splitlines()), 'images': images_of(stack)}
    stack.keep(data)
    return found


def images_of(stack):
    found = {}
    services = json.loads(stack.dc('config', '--format', 'json', quiet=False).stdout)['services']
    for name in ('core-api', 'web', 'opensearch', 'postgres', 'minio'):
        image = services[name]['image']
        inspected = sh(['docker', 'image', 'inspect', image, '--format',
                        '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'], check=False).stdout.split()
        found[name] = {'image': image, 'id': inspected[0] if inspected else None,
                       'revision': inspected[1] if len(inspected) > 1 else None}
    return found


def measure_run(stack, build, data, writers, environment, options, label):
    stack.use(build, environment)
    stack.start(data)
    stack.settle()
    stack.calm()
    stack.sql('CHECKPOINT')
    sampler = None
    if options.sample_waits:
        path = f'{options.out}/waits-{label}.txt'
        query = WAITS.format(count=int((options.warm + options.seconds) * 10))
        with open(path, 'w') as handle:
            sampler = subprocess.Popen(stack.command('exec', '-T', 'postgres', 'psql', '-U', 'penfii', '-d', 'penfii', '-At', '-F', ' ', '-q'),
                                       stdin=subprocess.PIPE, stdout=handle, stderr=subprocess.STDOUT, text=True)
        sampler.stdin.write(query)
        sampler.stdin.close()
    sensors = Sensors(options.server_cpus, options.load_cpus)
    load1 = os.getloadavg()[0]
    sensors.start()
    try:
        rps, errors = drive(stack.env['PENFII_PUBLIC_URL'], writers, options.seconds, options.warm)
    finally:
        clocks = sensors.stop()
    result = {'rps': rps, 'errors': errors, 'load1': round(load1, 2), **clocks}
    if options.idle_project:
        result['idleCpu'] = idle_cpu(options.idle_project)
    if sampler:
        sampler.wait(timeout=600)
        result['waits'] = count_waits(path)
    # A trial judges nothing: it may run beside other work.
    if not options.trial:
        if others := foreign(stack.project, options.idle_project):
            result['errors'][f'other test containers ran: {", ".join(others[:4])}'] = 1
        for problem in not_idle(result.get('idleCpu', {})):
            result['errors'][problem] = 1
    stack.down()
    return result


def count_waits(path):
    """Samples of active sessions by wait event."""
    found = {}
    for line in open(path):
        parts = line.split()
        if len(parts) >= 2 and parts[-1].isdigit():
            key = ':'.join(parts[:-1])
            found[key] = found.get(key, 0) + int(parts[-1])
    return dict(sorted(found.items(), key=lambda item: -item[1]))


# ---- the report ---------------------------------------------------------------------------------------------------

def report(result):
    lines = [f'# Performance gate: {result["verdict"]}', '']
    if result['trial']:
        lines += ['**TRIAL, NOT VALID**: a check that the tool runs, not a measurement.', '']
    machine = result['machine']
    lines += [f'{machine["cpu"]}, server CPUs {machine["serverCpus"]}, load CPUs {machine["loadCpus"]}, governor '
              f'{machine["governor"]}, Docker {machine["docker"]}, data profile {result["profile"]}', '']
    for name, build in result['builds'].items():
        images = build['images']
        lines.append(f'- {name}: {build["spec"]}; core-api {images["core-api"]["image"]} '
                     f'({images["core-api"]["revision"]}), PostgreSQL {images["postgres"]["image"]}'
                     + (f'; settings {result["environment"][name]}' if result['environment'].get(name) else ''))
    if result.get('idleProjects'):
        lines += ['', f'Left running as idle (at most {result["idleCpuLimit"]} CPU each): {", ".join(result["idleProjects"])}']
    lines += ['', f'Database: {result["builds"]["base"]["database"]}', '']
    for number, bundle in enumerate(result['bundles'], 1):
        lines += [f'## Bundle {number}{" (order reversed)" if bundle["reversed"] else ""}: '
                  f'load1 {bundle["load1"]} at the start'
                  + (f', idle projects\' CPU {bundle["idleCpu"]}' if 'idleCpu' in bundle else ''), '']
        for name, found in bundle['candidates'].items():
            lines += [f'### {name}: {found["outcome"]}', '', '| case | v0.7.2 writes/s | median | candidate writes/s | median | ratio | errors | |',
                      '|---|---|---|---|---|---|---|---|']
            for row in found['rows']:
                base, new = row['baseline'], row['candidate']
                lines.append(f'| {CASE_NAMES[row["case"]]} | {" ".join(map(str, base["values"]))} | {base["median"]} | '
                             f'{" ".join(map(str, new["values"]))} | {new["median"]} | {row["ratio"]:.3f} | '
                             f'{base["errors"]} / {new["errors"]} | {"; ".join(row["reasons"])} |')
            lines.append('')
        lines += ['| run | round | case | build | writes/s | load1 | server MHz | load MHz | °C (min median max) | idle CPU | errors |',
                  '|---|---|---|---|---|---|---|---|---|---|---|']
        for index, run in enumerate(bundle['runs'], 1):
            cells = [index, run['round'], run['case'], run['build'], run['rps'], run['load1'],
                     *[' '.join(map(str, run.get(key, []))) for key in ('serverMHz', 'loadMHz', 'celsius')], run.get('idleCpu', ''), run['errors'] or '']
            lines.append('| ' + ' | '.join(map(str, cells)) + ' |')
        lines.append('')
    return '\n'.join(lines) + '\n'


# ---- main ---------------------------------------------------------------------------------------------------------

def parse(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--candidate', action='append', required=True, metavar='[NAME=]KIND:VALUE')
    parser.add_argument('--cases', default=','.join(CASES), help=f'of {", ".join(CASES)} (the gate is all of them)')
    parser.add_argument('--set', action='append', default=[], metavar='NAME:KEY=VALUE', dest='environment',
                        help='a core-api variable of one candidate, for an experiment')
    parser.add_argument('--sample-waits', action='store_true', help='sample the database wait events every 100 ms')
    parser.add_argument('--profile', choices=('S', 'M', 'L'), default='L', help='size of the data (seed.py)')
    parser.add_argument('--server-cpus', type=cpu_list)
    parser.add_argument('--load-cpus', type=cpu_list)
    parser.add_argument('--out', help='result directory (default scripts/perf/runs/gate-<time>)')
    parser.add_argument('--project', default='penfii-perf-gate', help='Compose project of the stack')
    parser.add_argument('--idle-project', action='append', default=[], metavar='NAME',
                        help=f'a Compose project whose containers may stay, while they use at most {IDLE_CPU} CPU together')
    parser.add_argument('--trial', action='store_true',
                        help='check that the tool runs: profile S, one round of 3 s, no guard, result marked invalid')
    options = parser.parse_args(argv)
    options.candidate = [parse_candidate(text) for text in options.candidate]
    names = [name for name, _ in options.candidate]
    if len(set(names)) != len(names):
        parser.error('candidate names must differ')
    options.cases = options.cases.split(',')
    if not set(options.cases) <= set(CASES):
        parser.error(f'--cases: {", ".join(CASES)}')
    environment = {}
    for text in options.environment:
        name, _, pair = text.partition(':')
        key, separator, value = pair.partition('=')
        if name not in names or not separator or not key.startswith('PENFII_'):
            parser.error(f'--set is NAME:PENFII_KEY=VALUE with a candidate name, not {text!r}')
        environment.setdefault(name, {})[key] = value
    options.environment = environment
    options.rounds, options.seconds, options.warm = ROUNDS, SECONDS, WARM
    if options.trial:
        options.profile, options.rounds, options.seconds, options.warm = 'S', 1, 3, 1
    return options


def main(argv=None):
    options = parse(argv)
    available = sorted(os.sched_getaffinity(0))
    server, load = cpu_sets(l3_groups(available), available)
    options.server_cpus, options.load_cpus = options.server_cpus or server, options.load_cpus or load
    if len(available) < 8 or set(options.server_cpus) & set(options.load_cpus):
        print('not run: needs at least 8 CPUs, and the server and the load on different ones', file=sys.stderr)
        return 2
    if problems := ([] if options.trial else guard(options.project, options.idle_project)):
        print('not run: ' + '; '.join(problems), file=sys.stderr)
        return 2
    cache = os.path.join(HERE, 'runs', 'gate-cache')
    options.out = os.path.abspath(options.out or os.path.join(HERE, 'runs', f'gate-{time.strftime("%Y%m%d-%H%M%S")}'))
    work = f'{options.out}/work'
    os.makedirs(cache, exist_ok=True)
    os.makedirs(work, mode=0o700)

    builds = {'base': build_of('base', BASELINE, options.out, cache)}
    for name, spec in options.candidate:
        builds[name] = build_of(name, spec, options.out, cache)
    with socket.socket() as found:
        found.bind(('127.0.0.1', 0))
        port = found.getsockname()[1]
    stack = Stack(options.project, work, settings(port), options.server_cpus, f'{options.out}/stack.log')
    golden = f'{options.project}-data-seed'
    data = {name: f'{options.project}-data-{name}' for name in builds}
    result = {
        'trial': options.trial, 'profile': options.profile, 'cases': options.cases, 'environment': options.environment,
        'machine': {'cpu': next((line.split(':', 1)[1].strip() for line in open('/proc/cpuinfo') if line.startswith('model name')), '?'),
                    'serverCpus': options.server_cpus, 'loadCpus': options.load_cpus,
                    'governor': read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor', '?'),
                    'docker': sh(['docker', 'version', '--format', '{{.Server.Version}}']).stdout.strip()},
        'idleProjects': options.idle_project, 'idleCpuLimit': IDLE_CPU,
        'bundles': [], 'builds': {}, 'verdict': 'NOT RUN'}

    def save():
        api.save_json(f'{options.out}/result.json', result)
        if result['builds']:
            with open(f'{options.out}/summary.md', 'w') as handle:
                handle.write(report(result))

    try:
        stack.use(builds['base'])
        print('seeding the v0.7.2 data', flush=True)
        writers = seed(stack, work, golden, options.profile)
        for name, build in builds.items():
            print(f'preparing the data for {name}', flush=True)
            found = prepare(stack, build, golden, data[name])
            result['builds'][name] = {'spec': build['spec'], **found}

        os.sched_setaffinity(0, options.load_cpus)   # the load generator and its writers, not the containers
        identity = {name: f'{result["builds"][name]["images"]["core-api"]["id"]} {options.environment.get(name, {})}'
                    for name, _ in options.candidate}
        ledger_path = f'{cache}/bundles.json'
        ledger = api.load_json(ledger_path) if os.path.exists(ledger_path) else {}
        started = sorted({when for key in identity.values() for when in ledger.get(key, [])})

        def bundle(reverse):
            if not options.trial:
                # The preparation raised the load: the start condition is checked again once it has fallen.
                deadline = time.monotonic() + 900
                while (problems := guard(options.project, options.idle_project)) and time.monotonic() < deadline:
                    time.sleep(15)
                if problems:
                    raise RuntimeError('the start condition does not hold: ' + '; '.join(problems))
                for key in identity.values():
                    ledger[key] = [*ledger.get(key, []), time.time()]
                api.save_json(ledger_path, ledger)
            entry = {'reversed': reverse, 'load1': round(os.getloadavg()[0], 2), 'runs': [], 'candidates': {}}
            if options.idle_project:
                entry['idleCpu'] = idle_cpu(options.idle_project)
                if not options.trial and (problems := not_idle(entry['idleCpu'])):
                    raise RuntimeError('the start condition does not hold: ' + '; '.join(problems))
            result['bundles'].append(entry)
            names = ['base', *[name for name, _ in options.candidate]]
            for number, case, name in schedule(names, options.cases, options.rounds, reverse):
                label = f'{len(result["bundles"])}-{number}-{case}-{name}'
                run = measure_run(stack, builds[name], data[name], writers[case], options.environment.get(name), options, label)
                entry['runs'].append({'round': number, 'case': case, 'build': name, **run})
                print(f'bundle {len(result["bundles"])} round {number} {case} {name}: {run["rps"]} writes/s {run["errors"] or ""}', flush=True)
                save()
            for name, _ in options.candidate:
                outcome, rows = judge(entry['runs'], 'base', name, options.cases, options.rounds)
                entry['candidates'][name] = {'outcome': outcome, 'rows': rows}
            outcome = worst([found['outcome'] for found in entry['candidates'].values()])
            print(f'bundle {len(result["bundles"])}: {outcome}', flush=True)
            return outcome

        if options.trial:
            outcomes = [bundle(False)]
        else:
            if why := refused(started, time.time()):
                print(f'not run: {why}', file=sys.stderr)
                return 2
            outcomes = decide(bundle, started)
        result['verdict'] = 'TRIAL, NOT VALID' if options.trial else outcomes[-1]
        if set(options.cases) != set(CASES):
            result['verdict'] += f' (only {", ".join(options.cases)}: not the gate)'
        save()
    finally:
        stack.down()
        for volume in sh(['docker', 'volume', 'ls', '-q', '--filter', f'name={options.project}-data-'], check=False).stdout.split():
            sh(['docker', 'volume', 'rm', '-f', volume], check=False)
        shutil.rmtree(work, ignore_errors=True)   # throwaway credentials
    print(f'{result["verdict"]}: {options.out}/summary.md')
    if options.trial:
        return 1 if any(run['errors'] for found in result['bundles'] for run in found['runs']) else 0
    return 0 if result['verdict'] == 'PASS' else 1


if __name__ == '__main__':
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda *_: sys.exit(143))   # the finally blocks remove the stack
    sys.exit(main())
