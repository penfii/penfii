"""Request lines of a core-api log and the per-route summary (PFI-264, PFI-279). Standard library only.

core-api writes one `info` line per request with the method, the matched route template, the status and the latency;
nothing here keeps ids, addresses or bodies.
"""
import collections
import math
import re

_ANSI = re.compile(r'\x1b\[[0-9;]*m')
_LINE = re.compile(
    r'^(?P<ts>\d{4}-\d\d-\d\dT[\d:.]+Z)\s+(?P<level>[A-Z]+)\s+(?:request\{method=(?P<method>[A-Z]+)'
    r'(?: route="(?P<route>[^"]*)")?[^}]*\}: )?(?P<target>[\w:]+): (?P<rest>.*)$')
_DONE = re.compile(r'finished processing request latency=(\d+) ms status=(\d{3})')
PROBES = ('/healthz', '/readyz')


def line(raw):
    """The parts of one log line, or None. ANSI colours are removed."""
    return _LINE.match(_ANSI.sub('', raw.rstrip('\n')))


def request(match):
    """(ts, method, route, status, latency_ms) of a finished-request line, or None."""
    done = _DONE.search(match['rest'])
    if not done or not match['target'].endswith('on_response'):
        return None
    return match['ts'], match['method'], match['route'] or 'unmatched', int(done[2]), int(done[1])


def requests(lines):
    for raw in lines:
        match = line(raw)
        row = match and request(match)
        if row:
            yield row


def percentile(ordered, q):
    """Nearest-rank percentile of a sorted, non-empty list."""
    return ordered[max(0, math.ceil(q * len(ordered)) - 1)]


def budget(method, route):
    """p95 budget in ms (PFI-228); None: not judged (file bytes, sockets, MCP, sign-in and password hashing, mail, hooks)."""
    if route.startswith(('/v1/files', '/v1/attachments', '/v1/ws', '/oauth', '/.well-known', '/mcp', '/v1/hooks')):
        return None
    if method != 'GET' and ('/session' in route or '/password' in route or '/invitations' in route):
        return None
    if '/search' in route:
        return 500
    if method == 'GET':
        return 500 if route.endswith('/board') else 200
    return 300


def summarize(rows):
    """{(method, route): {n, p50, p95, p99 (2xx and 3xx only), 5xx, 4xx: {status: count}}} of request rows."""
    found = collections.defaultdict(list)
    for _, method, route, status, latency in rows:
        if route not in PROBES:
            found[(method, route)].append((status, latency))
    out = {}
    for key, values in found.items():
        ok = sorted(latency for status, latency in values if status < 400)
        out[key] = {
            'n': len(values),
            **{name: percentile(ok, q) if ok else None for name, q in (('p50', .5), ('p95', .95), ('p99', .99))},
            '5xx': sum(status >= 500 for status, _ in values),
            '4xx': dict(sorted(collections.Counter(s for s, _ in values if 400 <= s < 500).items())),
        }
    return out


def table(summary):
    out = ['| method | route | n | p50 | p95 | p99 | 5xx | 4xx | p95 budget |', '|---|---|---|---|---|---|---|---|---|']
    for (method, route), row in sorted(summary.items(), key=lambda item: -item[1]['n']):
        four = ' '.join(f'{status}:{count}' for status, count in row['4xx'].items()) or '0'
        values = ' | '.join('-' if row[key] is None else str(row[key]) for key in ('p50', 'p95', 'p99'))
        out.append(f"| {method} | {route} | {row['n']} | {values} | {row['5xx']} | {four} | {budget(method, route) or '-'} |")
    return '\n'.join(out)
