#!/usr/bin/env python3
"""PFI-264: resource samples of a stack made by stack.sh, appended to RUN_DIR/resources.csv as `ts,metric,value`.

  python3 -I scripts/perf/collect.py --run RUN_DIR [--every 30]    # until SIGTERM or Ctrl-C; --once for one sample

Reads only: docker stats/inspect, the open descriptors of core-api, SELECTs in PostgreSQL, the size of the MinIO
data directory and of the search indices.
"""
import argparse
import json
import os
import re
import signal
import subprocess
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SERVICES = ('core-api', 'postgres', 'opensearch', 'minio', 'web')
UNITS = {'B': 1, 'kB': 1000, 'KiB': 1024, 'MB': 1000 ** 2, 'MiB': 1024 ** 2, 'GB': 1000 ** 3, 'GiB': 1024 ** 3}

SQL = """
BEGIN TRANSACTION READ ONLY;
SELECT 'db.conn.'||coalesce(state,'none')||'.'||coalesce(wait_event_type,'cpu'), count(*) FROM pg_stat_activity
  WHERE datname = current_database() AND usename = :'runtime' GROUP BY 1;
SELECT 'db.conn.total', count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename = :'runtime';
SELECT 'db.idle_in_tx_max_s', coalesce(max(extract(epoch FROM now() - state_change)), 0)::int FROM pg_stat_activity
  WHERE datname = current_database() AND state LIKE 'idle in transaction%';
SELECT 'db.size', pg_database_size(current_database());
SELECT 'db.table.'||relname, pg_total_relation_size(relid) FROM pg_stat_user_tables
  WHERE schemaname = 'penfii' ORDER BY 2 DESC LIMIT 10;
SELECT 'receipts.pending', count(*) FROM penfii.consumer_receipts WHERE state IN ('PENDING','RUNNING');
SELECT 'receipts.oldest_s', coalesce(max(extract(epoch FROM now() - available_at)), 0)::int FROM penfii.consumer_receipts
  WHERE state IN ('PENDING','RUNNING') AND available_at <= now();
SELECT 'outbox.undispatched', count(*) FROM penfii.outbox WHERE dispatched_at IS NULL;
ROLLBACK;
"""


def run(*command, stdin=None):
    done = subprocess.run(command, capture_output=True, text=True, errors='replace', input=stdin, timeout=120)
    return done.stdout if done.returncode == 0 else ''


def size_of(text):
    found = re.match(r'\s*([\d.]+)\s*([A-Za-z]+)', text)
    return int(float(found[1]) * UNITS[found[2]]) if found and found[2] in UNITS else None


def containers(project):
    out = run('docker', 'ps', '-a', '--filter', f'label=com.docker.compose.project={project}',
              '--filter', 'label=com.docker.compose.oneoff=False',
              '--format', '{{.Label "com.docker.compose.service"}}\t{{.ID}}')
    found = dict(line.split('\t') for line in out.splitlines() if '\t' in line)
    return {name: found[name] for name in SERVICES if name in found}


def sample(project):
    """{metric: value}; a part that cannot be read now (a service stopped by a fault) is left out."""
    ids = containers(project)
    out = {}
    if not ids:
        return out
    by_id = {value: name for name, value in ids.items()}
    for line in run('docker', 'stats', '--no-stream', '--format', '{{json .}}', *ids.values()).splitlines():
        row = json.loads(line)
        name = by_id.get(row['ID'])
        if name:
            memory = size_of(row['MemUsage'])
            if memory:  # a stopped container reads 0
                out[f'rss.{name}'] = memory
                out[f'cpu.{name}'] = float(row['CPUPerc'].rstrip('%'))
    for found in json.loads(run('docker', 'inspect', *ids.values()) or '[]'):
        name = found['Config']['Labels']['com.docker.compose.service']
        out[f'restarts.{name}'] = found['RestartCount']
        out[f'oom.{name}'] = int(found['State']['OOMKilled'])
    if 'core-api' in ids:
        listed = run('docker', 'exec', ids['core-api'], 'sh', '-c', 'ls /proc/1/fd').split()
        if listed:
            out['fds.core-api'] = len(listed)
    if 'postgres' in ids:
        runtime = 'penfii_app'
        rows = run('docker', 'exec', '-i', ids['postgres'], 'psql', '-U', 'penfii', '-d', 'penfii', '-qAt', '-F', '\t',
                   '-v', 'ON_ERROR_STOP=1', '-v', f'runtime={runtime}', stdin=SQL)
        out.update((key, int(value)) for key, value in (line.split('\t') for line in rows.splitlines() if '\t' in line))
    if 'minio' in ids:
        used = run('docker', 'exec', ids['minio'], 'du', '-sk', '/data').split()
        if used:
            out['minio.bytes'] = int(used[0]) * 1024
    if 'opensearch' in ids:
        stores = run('docker', 'exec', ids['opensearch'], 'curl', '-fs',
                     'http://localhost:9200/_cat/indices?h=store.size&bytes=b').split()
        if stores:
            out['search.bytes'] = sum(map(int, stores))
    return out


def append(path, project):
    now = int(time.time())
    with open(path, 'a') as handle:
        for metric, value in sample(project).items():
            handle.write(f'{now},{metric},{value}\n')


def project_of(run_dir):
    for line in open(os.path.join(run_dir, 'env')):
        if line.startswith('COMPOSE_PROJECT_NAME='):
            return line.strip().split('=', 1)[1]
    raise SystemExit(f'no COMPOSE_PROJECT_NAME in {run_dir}/env')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run', required=True)
    parser.add_argument('--every', type=int, default=30)
    parser.add_argument('--once', action='store_true')
    arguments = parser.parse_args()
    project, path = project_of(arguments.run), os.path.join(arguments.run, 'resources.csv')
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    while True:
        due = time.monotonic() + arguments.every
        append(path, project)
        if arguments.once or stop.wait(max(0, due - time.monotonic())):
            return


if __name__ == '__main__':
    main()
