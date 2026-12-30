"""PFI-279: what observe.py keeps of a log, on made-up lines and with no containers."""
import argparse
import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from unittest import mock

import observe

_SPAN = 'request{method=GET route="/v1/tickets/{id}" request_id=req-secret-1}: '
LOG = '\n'.join([
    f'2026-12-24T01:00:00.000001Z  INFO {_SPAN}tower_http::trace::on_response: finished processing request latency=12 ms status=200',
    '2026-12-24T01:00:01.000001Z  INFO request{method=GET request_id=req-secret-2}: tower_http::trace::on_response: '
    'finished processing request latency=1 ms status=404',
    # A 5xx writes two lines; it is one request and one error.
    f'2026-12-24T01:00:02.000001Z  INFO {_SPAN}tower_http::trace::on_response: finished processing request latency=40 ms status=500',
    f'2026-12-24T01:00:02.000002Z ERROR {_SPAN}tower_http::trace::on_failure: response failed latency=40 ms',
    '2026-12-24T01:00:03.000001Z  WARN penfii::diag: oauth refused client=203.0.113.9 user_agent="SecretAgent/1.0"',
])
PRIVATE = ('203.0.113.9', 'SecretAgent', 'req-secret', 'user_agent')


def docker(*cmd, check=False, stdin=None):
    out = ''
    if cmd[:2] == ('docker', 'ps'):
        out = 'core-api\tc1\n'
    elif cmd[:2] == ('docker', 'logs'):
        out = LOG
    elif cmd[0] == 'sh':
        out = LOG.split('\n')[0]
    elif cmd[:2] == ('docker', 'inspect'):
        out = json.dumps([{'Config': {'Labels': {'com.docker.compose.service': 'core-api'}, 'Image': 'i'},
                           'RestartCount': 0, 'State': {'OOMKilled': False, 'StartedAt': 's', 'Status': 'running'}}])
    return subprocess.CompletedProcess(cmd, 0, out, '')


class Observe(unittest.TestCase):
    def test_requests_are_counted_once_and_nothing_private_is_kept(self):
        with tempfile.TemporaryDirectory() as out, mock.patch.object(observe, 'run', docker):
            args = argparse.Namespace(out=out, project='penfii')
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                observe.collect(args)
                observe.report(args)
                observe.collect(args)  # the same log again adds nothing
            kept = ''.join(open(os.path.join(out, name), encoding='utf-8').read() for name in sorted(os.listdir(out)))
        text = printed.getvalue()
        self.assertIn('3 requests', text)
        self.assertIn('0 requests', text)
        self.assertIn('requests 3, 5xx 1;', text)
        self.assertIn('| GET | unmatched | 1 |', text)
        self.assertIn('- GET /v1/tickets/{id}: n=1', text)
        self.assertIn("'ERROR tower_http::trace::on_failure': 1", text)
        for private in PRIVATE:
            self.assertNotIn(private, kept + text)

    def test_a_backlog_is_flagged_only_the_second_time_in_a_row(self):
        with tempfile.TemporaryDirectory() as out:
            open(os.path.join(out, 'requests.tsv'), 'w').close()
            with open(os.path.join(out, 'snapshots.jsonl'), 'w') as handle:
                for at, seconds in (('run1', 90), ('run2', 5), ('run3', 90), ('run4', 120)):
                    handle.write(json.dumps({'at': at, 'log_gap': False, 'containers': [], 'warnings': {},
                                             'readyz': {'status': 'ok', 'receipts': {'oldestWaitingSeconds': seconds}}}) + '\n')
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                observe.report(argparse.Namespace(out=out))
        self.assertIn('run4: a delivery waits', printed.getvalue())
        self.assertNotIn('run3: a delivery waits', printed.getvalue())
        self.assertNotIn('run1: a delivery waits', printed.getvalue())

    def test_two_releases_are_compared_only_where_both_have_enough_answers(self):
        with tempfile.TemporaryDirectory() as old, tempfile.TemporaryDirectory() as new:
            for folder, latency, many in ((old, 10, 200), (new, 20, 250)):
                with open(os.path.join(folder, 'requests.tsv'), 'w') as handle:
                    for route, count, status in (('/v1/me', many, 200), ('/v1/some', 20, 200), ('/v1/few', 19, 200), ('/v1/refused', 300, 401)):
                        handle.write(f'2026-12-24T01:00:00Z\tGET\t{route}\t{status}\t{latency}\n' * count)
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                observe.compare(old, new)
        text = printed.getvalue()
        self.assertIn('| GET | /v1/me | 200 | 250 | 10 | 20 | 10 | 20 |', text)
        self.assertIn('| GET | /v1/some | 20 | 20 | 10 | 20 | unverified | unverified |', text)
        self.assertNotIn('/v1/few', text)
        self.assertNotIn('/v1/refused', text)


if __name__ == '__main__':
    unittest.main()
