#!/usr/bin/env python3
"""PFI-264: PASS, FAIL, SKIP (not enough data) or INFO for every rule, from the files of one run.

  python3 -I scripts/perf/verdict.py RUN_DIR       # writes RUN_DIR/verdict.md; exit 1 when a rule fails

Reads phases.json, resources.csv, load.csv, faults.csv, core-api.log and meta.json. Every rule is the one of the
ticket; a rule whose window the run is too short for is SKIP, never PASS.
"""
import collections
import csv
import datetime
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import logs  # noqa: E402

HALF_HOUR = 1800


def series(rows):
    """{metric: [(ts, value)]} of `ts,metric,value` rows; values that are not numbers stay text."""
    found = collections.defaultdict(list)
    for ts, metric, *value in rows:
        text = ','.join(value)
        try:
            number = float(text)
        except ValueError:
            number = text
        found[metric].append((float(ts), number))
    return found


def within(points, window):
    return [value for ts, value in points if window and window[0] <= ts <= window[1]]


def outside(ts, windows):
    return not any(start <= ts <= end for start, end in windows)


def errors(rows, fault_windows, mcp_errors):
    """5xx and unexpected 4xx outside the fault windows. Expected: 409 (revision conflict) and MCP 429."""
    bad = collections.Counter()
    for ts, method, route, status, _ in rows:
        if status < 400 or not outside(ts, fault_windows):
            continue
        if status == 409 or (status == 429 and route == '/mcp'):
            continue
        bad[f'{method} {route} {status}'] += 1
    for text in mcp_errors:
        bad[f'MCP {text[:80]}'] += 1
    return ('FAIL' if bad else 'PASS'), '; '.join(f'{key} x{count}' for key, count in bad.most_common(8)) or 'none'


def latency_budget(rows, steady):
    summary = logs.summarize(row for row in rows if steady and steady[0] <= row[0] <= steady[1])
    over, judged = [], 0
    for (method, route), row in summary.items():
        limit = logs.budget(method, route)
        if limit and row['p95'] is not None and row['n'] >= 20:
            judged += 1
            if row['p95'] > limit:
                over.append(f"{method} {route} p95 {row['p95']} > {limit} ms")
    if not judged:
        return 'SKIP', 'no route with a budget had 20 requests in the steady window'
    return ('FAIL' if over else 'PASS'), '; '.join(over) or f'{judged} routes within budget (n >= 20)'


def latency_trend(rows, steady):
    if not steady or steady[1] - steady[0] < 2 * HALF_HOUR:
        return 'SKIP', 'steady window shorter than 60 min'
    second = logs.summarize(r for r in rows if steady[0] + HALF_HOUR <= r[0] < steady[0] + 2 * HALF_HOUR)
    last = logs.summarize(r for r in rows if steady[1] - HALF_HOUR <= r[0] <= steady[1])
    worse, judged = [], 0
    for key, row in last.items():
        before = second.get(key)
        if before and min(row['n'], before['n']) >= 100 and row['p95'] is not None and before['p95']:
            judged += 1
            if row['p95'] > 1.3 * before['p95']:
                worse.append(f"{key[0]} {key[1]} p95 {before['p95']} -> {row['p95']} ms")
    if not judged:
        return 'SKIP', 'no route had 100 requests in both half hours'
    return ('FAIL' if worse else 'PASS'), '; '.join(worse) or f'{judged} routes: last 30 min p95 <= 1.3 x second 30 min'


def leak(points, load, idle, baseline_fds=None):
    """The growth rule over the load window, and for descriptors the check 15 minutes after the load stopped."""
    parts, verdicts = [], []
    if load and load[1] - load[0] >= 4 * HALF_HOUR:
        early = within(points, (load[0] + HALF_HOUR, load[0] + 2 * HALF_HOUR))
        tail = [within(points, (load[1] - (3 - k) * HALF_HOUR, load[1] - (2 - k) * HALF_HOUR)) for k in range(3)]
        if early and all(tail):
            first, medians = statistics.median(early), [statistics.median(part) for part in tail]
            grew = medians[2] > 1.15 * first and medians[0] < medians[1] < medians[2]
            verdicts.append('FAIL' if grew else 'PASS')
            parts.append(f'30-60 min median {first:.0f}; last three half hours {", ".join(f"{m:.0f}" for m in medians)}')
        else:
            verdicts.append('SKIP')
            parts.append('samples missing')
    else:
        verdicts.append('SKIP')
        parts.append('load window shorter than 120 min')
    if baseline_fds is not None:
        after = within(points, idle)
        if not after or idle[1] - idle[0] < 900:
            verdicts.append('SKIP')
            parts.append(f'idle shorter than 15 min (fds before {baseline_fds}, last {after[-1] if after else "-":})')
        else:
            verdicts.append('FAIL' if after[-1] > baseline_fds + 10 else 'PASS')
            parts.append(f'fds before {baseline_fds}, 15 min after the load {after[-1]:.0f}')
    worst = 'FAIL' if 'FAIL' in verdicts else 'SKIP' if 'SKIP' in verdicts else 'PASS'
    return worst, '; '.join(parts)


def connections(resources, limit):
    total = [value for _, value in resources.get('db.conn.total', [])]
    idle = [value for _, value in resources.get('db.idle_in_tx_max_s', [])]
    if not total:
        return 'SKIP', 'no sample'
    bad = max(total) > limit + 1 or max(idle, default=0) > 60
    return ('FAIL' if bad else 'PASS'), f'at most {max(total):.0f} of {limit}+1; longest idle in transaction {max(idle, default=0):.0f} s'


def delivery(resources, steady, idle):
    oldest = within(resources.get('receipts.oldest_s', []), steady)
    pending = resources.get('receipts.pending', [])
    after = within(pending, idle)
    if not oldest or not after:
        return 'SKIP', 'no sample in the steady or idle window'
    late = [value for ts, value in pending if idle[0] + 300 <= ts <= idle[1]] or after[-1:]
    bad = max(oldest) > 60 or any(late)
    return ('FAIL' if bad else 'PASS'), (f'oldest waiting receipt at most {max(oldest):.0f} s; '
                                         f'{late[-1]:.0f} waiting {"5 min after" if idle[1] - idle[0] >= 300 else "at the end after"} the load')


def waits(resources):
    """What core-api counted itself: told, never judged."""
    def last(name):
        return (resources.get(f'api.{name}') or [(0, 0)])[-1][1]

    def most(name):
        return max((value for _, value in resources.get(f'api.{name}', [])), default=0)

    probes = last('db_pool_probe_seconds_count')
    if not probes:
        return 'SKIP', 'no sample of /metrics'
    slow = probes - last('db_pool_probe_seconds_bucket.0.1')
    due = {name.rsplit('.', 1)[1]: most(name.removeprefix('api.'))
           for name in resources if name.startswith('api.deliveries_due.')}
    behind = ', '.join(f'{name} {value:.0f}' for name, value in sorted(due.items(), key=lambda row: -row[1]) if value)
    return 'INFO', (f'{slow:.0f} of {probes:.0f} connection probes over 0.1 s, on average '
                    f'{last("db_pool_probe_seconds_sum") / probes * 1000:.1f} ms; at most {most("db_lock_waiting"):.0f} '
                    f'connections waiting for a lock; most deliveries due: {behind or "none"}')


def cache(resources, fault_windows):
    parts, dead = [], []
    for name in ('postgres', 'opensearch'):
        values = [value for _, value in resources.get(f'rss.{name}', [])]
        if values:
            parts.append(f'{name} {values[0] / 2 ** 20:.0f} -> {values[-1] / 2 ** 20:.0f} MiB')
    for metric, points in resources.items():
        if metric.startswith(('oom.', 'restarts.')) and any(value and outside(ts, fault_windows) for ts, value in points):
            dead.append(metric)
    return ('FAIL' if dead else 'PASS'), '; '.join(parts + ([f'killed or restarted: {", ".join(dead)}'] if dead else []))


def storage(resources, rows, load):
    writes = sum(1 for ts, method, _, status, _ in rows
                 if load and load[0] <= ts <= load[1] and method != 'GET' and status < 400)
    if not writes:
        return 'INFO', 'no write in the load window'
    parts = []
    for metric in sorted(resources):
        if metric.startswith('db.table.') or metric in ('db.size', 'minio.bytes', 'search.bytes'):
            values = within(resources[metric], load)
            if len(values) > 1 and values[-1] > values[0]:
                per_thousand = (values[-1] - values[0]) / writes * 1000
                parts.append((per_thousand, f'{metric.removeprefix("db.table.")} {per_thousand / 1024:.0f} KiB'))
    total = next((value for value, text in parts if text.startswith('db.size ')), 0)
    rate = writes / (load[1] - load[0])
    year = total * rate * 8 * 3600 * 250 / 1000
    return 'INFO', (f'{writes} writes ({rate:.1f}/s); growth per 1,000 writes: '
                    f'{", ".join(text for _, text in sorted(parts, reverse=True)[:8])}; database after a year of 250 '
                    f'8-hour days at this rate: +{year / 2 ** 30:.1f} GiB')


def judge(data):
    """[(rule, verdict, detail)] from the parsed files of a run."""
    phases, rows, resources, load, faults = data['phases'], data['requests'], data['resources'], data['load'], data['faults']
    fault_windows = [tuple(map(float, row[-1].split())) for row in faults if row[2] == 'window']
    steady, idle = phases.get('steady'), phases.get('idle')
    whole = phases.get('load')
    loaded = [row for row in rows if whole and whole[0] <= row[0] <= whole[1]]
    mcp_errors = [value for _, value in load.get('mcp.tool_error', [])] + [value for _, value in load.get('generator.error', [])]
    lost = load.get('notify.lost', [])
    notify = sorted(value for _, value in load.get('notify.ms', []))
    out = [
        ('errors (5xx, unexpected 4xx)', *errors(loaded, fault_windows, mcp_errors)),
        ('latency budget (PFI-228)', *latency_budget(rows, steady)),
        ('latency trend', *latency_trend(rows, steady)),
        ('core-api memory growth', *leak(resources.get('rss.core-api', []), whole, idle)),
        ('core-api descriptors', *leak(resources.get('fds.core-api', []), whole, idle, data['meta']['baselineFds'])),
        ('PostgreSQL and OpenSearch memory, OOM, restarts', *cache(resources, fault_windows)),
        ('database connections', *connections(resources, data['meta']['dbMaxConnections'])),
        ('delivery backlog', *delivery(resources, steady, idle)),
        ('waits inside core-api', *waits(resources)),
        ('storage growth', *storage(resources, rows, whole)),
        ('notification arrival', 'FAIL' if lost else 'INFO' if notify else 'SKIP',
         (f'n={len(notify)} p50 {logs.percentile(notify, .5):.0f} ms p95 {logs.percentile(notify, .95):.0f} ms; '
          if notify else 'no sample; ') + f'{len(lost)} lost'),
    ]
    checks = [row for row in faults if row[2] != 'window']
    for _, fault, check, verdict, detail in checks:
        out.append((f'{fault}: {check}', verdict, detail))
    if not checks:
        out.append(('fault recovery', 'SKIP', 'the faults were not run'))
    return out


def stamp(text):
    return datetime.datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp()


def read(run):
    def rows(name):
        path = os.path.join(run, name)
        if not os.path.exists(path):
            return []
        with open(path, newline='') as handle:
            return [line for line in csv.reader(handle) if line]

    def parsed(name):
        with open(os.path.join(run, name)) as handle:
            return json.load(handle)

    with open(os.path.join(run, 'core-api.log'), errors='replace') as handle:
        requests = [(stamp(ts), *rest) for ts, *rest in logs.requests(handle)]
    return {'phases': parsed('phases.json'), 'meta': parsed('meta.json'), 'requests': requests,
            'resources': series(rows('resources.csv')), 'load': series(rows('load.csv')), 'faults': rows('faults.csv')}


def report(data, results):
    steady = data['phases'].get('steady')
    summary = logs.summarize(r for r in data['requests'] if steady and steady[0] <= r[0] <= steady[1])
    lines = ['# Load run verdict', '', '```', json.dumps(data['meta'], indent=1), '```', '',
             '| rule | verdict | detail |', '|---|---|---|']
    lines += [f"| {rule} | {verdict} | {detail.replace('|', '/')} |" for rule, verdict, detail in results]
    lines += ['', '## Routes, steady window (core-api log)', '', logs.table(summary), '']
    return '\n'.join(lines)


def main(run):
    data = read(run)
    results = judge(data)
    text = report(data, results)
    with open(os.path.join(run, 'verdict.md'), 'w') as handle:
        handle.write(text)
    print(text)
    return 1 if any(verdict == 'FAIL' for _, verdict, _ in results) else 0


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
