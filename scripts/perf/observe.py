#!/usr/bin/env python3
"""PFI-279: read-only observation of a running Penfii Compose deployment.

  DOCKER_HOST=ssh://<host> python3 -I scripts/perf/observe.py collect --out DIR [--project penfii]   # one DIR per release
  python3 -I scripts/perf/observe.py report --out DIR [--against DIR_OF_THE_RELEASE_BEFORE]

`collect` only runs `docker ps/logs/inspect/stats`, `wget` of /readyz inside the web container, `df` inside
two containers and SELECTs in a read-only transaction. It writes nothing outside DIR.
Raw log lines are never stored: only time, method, route template, status and latency; no ids, addresses,
user agents or bodies.
"""
import argparse
import collections
import csv
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import logs  # noqa: E402

# The routes that must be judged, or named as unverified with their sample count.
REQUIRED = (
    ('POST', '/v1/session/login'), ('GET', '/v1/me'), ('GET', '/v1/workspaces/{id}/space'),
    ('GET', '/v1/workspaces/{id}/inbox'), ('GET', '/v1/projects/{id}/board'), ('GET', '/v1/tickets/{id}'),
    ('PATCH', '/v1/tickets/{id}'), ('POST', '/v1/tickets/{id}/comments'), ('GET', '/v1/conversations/{id}/messages'),
    ('POST', '/v1/conversations/{id}/messages'), ('GET', '/v1/docs/{id}'), ('PUT', '/v1/docs/{id}/content'),
    ('GET', '/v1/workspaces/{id}/search'), ('GET', '/v1/files/{id}/content'), ('GET', '/v1/attachments/{id}/content'),
    ('POST', '/mcp'),
)

SQL = """
BEGIN TRANSACTION READ ONLY;
SELECT 'receipts.'||state, count(*) FROM penfii.consumer_receipts GROUP BY state;
SELECT 'outbox.undispatched', count(*) FROM penfii.outbox WHERE dispatched_at IS NULL;
SELECT 'automation_runs.'||state, count(*) FROM penfii.automation_runs WHERE state IN ('QUEUED','RUNNING') GROUP BY state;
SELECT 'connections.'||coalesce(state,'none'), count(*) FROM pg_stat_activity WHERE datname=current_database() GROUP BY state;
SELECT 'idle_in_transaction_over_60s', count(*) FROM pg_stat_activity WHERE state='idle in transaction' AND now()-state_change > interval '60 s';
SELECT 'database_bytes', pg_database_size(current_database());
SELECT 'table_bytes.'||relname, pg_total_relation_size(relid) FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;
ROLLBACK;
"""


def run(*cmd, check=False, stdin=None):
    done = subprocess.run(cmd, capture_output=True, text=True, errors='replace', input=stdin, timeout=600)
    if check and done.returncode:
        sys.exit(f'{cmd[:3]} failed: {done.stderr.strip()[:300]}')
    return done


def containers(project):
    out = run('docker', 'ps', '-a', '--filter', f'label=com.docker.compose.project={project}',
              '--format', '{{.Label "com.docker.compose.service"}}\t{{.ID}}', check=True).stdout
    found = dict(line.split('\t') for line in out.split('\n') if '\t' in line)
    if 'core-api' not in found:
        sys.exit(f'no core-api container in Compose project {project!r}')
    return found


def collect(args):
    os.makedirs(args.out, exist_ok=True)
    state_file = os.path.join(args.out, 'state.json')
    state = json.load(open(state_file)) if os.path.exists(state_file) else {}
    last = state.get('last', '')
    ids = containers(args.project)
    output = run('docker', 'logs', *(['--since', last] if last else []), ids['core-api'], check=True)
    rows, other, first, newest = [], collections.Counter(), None, last
    for raw in (output.stdout + output.stderr).split('\n'):
        match = logs.line(raw)
        if not match:
            continue
        ts = match['ts']
        first = min(first or ts, ts)
        if ts <= last:
            continue
        newest = max(newest, ts)
        row = logs.request(match)
        if row:
            rows.append(row)
        elif match['level'] in ('WARN', 'ERROR'):
            other[f"{match['level']} {match['target']}"] += 1
    with open(os.path.join(args.out, 'requests.tsv'), 'a', newline='') as handle:
        csv.writer(handle, delimiter='\t').writerows(sorted(rows))

    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    snap = {'at': now, 'requests': len(rows), 'warnings': other}
    # The oldest line Docker still holds is newer than what was read last time: rotation or a new container lost lines.
    head = run('sh', '-c', 'docker logs "$1" 2>&1 | head -n 1', 'sh', ids['core-api']).stdout
    oldest = logs.line(head)
    snap['log_gap'] = bool(last and oldest and oldest['ts'] > last)
    inspect = json.loads(run('docker', 'inspect', *ids.values(), check=True).stdout)
    snap['containers'] = [{
        'service': c['Config']['Labels'].get('com.docker.compose.service'), 'restarts': c['RestartCount'],
        'oom': c['State']['OOMKilled'], 'startedAt': c['State']['StartedAt'], 'status': c['State']['Status'],
        'image': c['Config']['Image']} for c in inspect]
    stats = run('docker', 'stats', '--no-stream', '--format', '{{json .}}', *ids.values()).stdout
    snap['stats'] = [{k: s[k] for k in ('Name', 'CPUPerc', 'MemUsage', 'MemPerc', 'PIDs')}
                     for s in map(json.loads, filter(None, stats.split('\n')))]
    ready = run('docker', 'exec', ids['web'], 'wget', '-qO-', 'http://127.0.0.1:8080/readyz') if 'web' in ids else None
    snap['readyz'] = json.loads(ready.stdout) if ready and ready.stdout.startswith('{') else None
    snap['df'] = {s: run('docker', 'exec', ids[s], 'df', '-Pk', p).stdout.strip().split('\n')[-1].split()[1:5]
                  for s, p in (('postgres', '/var/lib/postgresql/data'), ('opensearch', '/usr/share/opensearch/data'))
                  if s in ids}
    sql = run('docker', 'exec', '-i', ids['postgres'], 'psql', '-U', 'penfii', '-d', 'penfii', '-v', 'ON_ERROR_STOP=1',
              '-qAt', '-F', '\t', stdin=SQL) if 'postgres' in ids else None
    if sql and sql.returncode == 0:
        snap['db'] = {k: int(v) for k, v in (line.split('\t') for line in sql.stdout.split('\n') if '\t' in line)}
    else:
        snap['db_error'] = sql.stderr.strip()[:200] if sql else 'no postgres container'
    with open(os.path.join(args.out, 'snapshots.jsonl'), 'a') as handle:
        handle.write(json.dumps(snap) + '\n')
    json.dump({'last': newest, 'first': state.get('first') or first}, open(state_file, 'w'))
    print(f"{len(rows)} requests, log_gap={snap['log_gap']}, restarts={sum(c['restarts'] for c in snap['containers'])}")


def answered(folder):
    """The latencies of the successful answers by route, sorted, and the first and last request."""
    routes, times = collections.defaultdict(list), []
    with open(os.path.join(folder, 'requests.tsv')) as handle:
        for ts, method, route, status, latency in csv.reader(handle, delimiter='\t'):
            if route not in logs.PROBES:
                times.append(ts)
                if int(status) < 400:
                    routes[(method, route)].append(int(latency))
    return {key: sorted(rows) for key, rows in routes.items()}, (min(times, default='-'), max(times, default='-'))


def compare(old, new):
    """Only what both releases have enough answers for: p50 from 20, p95 from 200."""
    (before, before_time), (now, now_time) = answered(old), answered(new)
    print(f'\nbefore: {before_time[0]} to {before_time[1]}; now: {now_time[0]} to {now_time[1]}')
    print('| method | route | n before | n now | p50 before | p50 now | p95 before | p95 now |')
    print('|---|---|---|---|---|---|---|---|')
    for key in sorted(before.keys() & now.keys(), key=lambda key: -len(now[key])):
        a, b = before[key], now[key]
        if min(len(a), len(b)) < 20:
            continue
        p95 = [logs.percentile(rows, .95) if min(len(a), len(b)) >= 200 else 'unverified' for rows in (a, b)]
        print(f'| {key[0]} | {key[1]} | {len(a)} | {len(b)} | {logs.percentile(a, .5)} | {logs.percentile(b, .5)} | {p95[0]} | {p95[1]} |')


def report(args):
    by_route, days = collections.defaultdict(list), set()
    total, total_5xx = 0, 0
    with open(os.path.join(args.out, 'requests.tsv')) as handle:
        for ts, method, route, status, latency in csv.reader(handle, delimiter='\t'):
            if route in logs.PROBES:
                continue
            days.add(ts[:10])
            by_route[(method, route)].append((int(status), int(latency)))
    # The columns of logs.table (the load tests), so that the two can be compared, plus the verdict.
    print('| method | route | n | p50 | p95 | p99 | 5xx | 4xx | p95 budget | verdict |')
    print('|---|---|---|---|---|---|---|---|---|---|')
    for (method, route), rows in sorted(by_route.items(), key=lambda item: -len(item[1])):
        n = len(rows)
        total += n
        errors = sum(s >= 500 for s, _ in rows)
        total_5xx += errors
        ok = sorted(l for s, l in rows if s < 400)
        m = len(ok)
        show = lambda q, need: str(logs.percentile(ok, q)) if m >= need else 'unverified'
        codes = collections.Counter(s for s, _ in rows if 400 <= s < 500)
        four = ' '.join(f'{status}:{count}' for status, count in sorted(codes.items())) or '0'
        limit = logs.budget(method, route)
        why = []
        if errors:
            why.append(f'{errors} 5xx')
        if limit and m >= 200 and logs.percentile(ok, .95) > limit:
            why.append(f'p95 > {limit} ms')
        if m >= 1000 and limit and logs.percentile(ok, .99) > 2000:
            why.append('p99 > 2000 ms')
        verdict = 'INVESTIGATE: ' + ', '.join(why) if why else ('within' if limit and m >= 200 else ('not judged' if not limit else 'unverified (n)'))
        print(f'| {method} | {route} | {n} | {show(.5, 20)} | {show(.95, 200)} | {show(.99, 1000)} | {errors} | {four} | {limit or "-"} | {verdict} |')
    bound = f'; no 5xx: 95% upper bound of the rate {300 / total:.2f}%' if total and not total_5xx else ''
    print(f'\nrequests {total}, 5xx {total_5xx}{bound}; days with traffic {len(days)}')
    print('required routes without 200 successful answers (unverified):')
    for method, route in REQUIRED:
        answered = sum(status < 400 for status, _ in by_route.get((method, route), []))
        if answered < 200:
            print(f'- {method} {route}: n={answered}')
    snaps = [json.loads(line) for line in open(os.path.join(args.out, 'snapshots.jsonl'))]
    flags = []
    waited = False
    for snap in snaps:
        at = snap['at']
        oldest = ((snap.get('readyz') or {}).get('receipts') or {}).get('oldestWaitingSeconds') or 0
        if oldest > 60 and waited:
            flags.append(f'{at}: a delivery waits over 60 s for the second run in a row ({oldest} s)')
        waited = oldest > 60
        if snap['log_gap']:
            flags.append(f'{at}: log lines were lost since the run before (collect more often)')
        for c in snap['containers']:
            if c['oom'] or c['restarts']:
                flags.append(f"{at}: {c['service']} restarts={c['restarts']} oom={c['oom']}")
        ready = snap.get('readyz')
        if not ready or ready['status'] != 'ok':
            flags.append(f"{at}: readyz {ready['status'] if ready else 'no answer'}")
        db = snap.get('db', {})
        if 'db_error' in snap:
            flags.append(f"{at}: database not read: {snap['db_error']}")
        for key in ('receipts.DEAD', 'idle_in_transaction_over_60s'):
            if db.get(key):
                flags.append(f'{at}: {key}={db[key]}')
        for service, row in snap.get('df', {}).items():
            if len(row) == 4 and int(row[3].rstrip('%')) >= 80:
                flags.append(f'{at}: {service} data disk {row[3]} used')
    print(f'snapshots {len(snaps)}; flags:' if flags else f'snapshots {len(snaps)}; no resource flag')
    print('\n'.join(flags))
    warnings = collections.Counter()
    for snap in snaps:
        warnings.update(snap['warnings'])
    print('warnings and errors by source:', dict(warnings) or 'none')
    if getattr(args, 'against', None):
        compare(args.against, args.out)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['collect', 'report'])
    parser.add_argument('--out', required=True)
    parser.add_argument('--against', help='the folder of the release before, for report')
    parser.add_argument('--project', default='penfii')
    args = parser.parse_args()
    (collect if args.command == 'collect' else report)(args)
