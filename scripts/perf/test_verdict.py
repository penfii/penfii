"""python3 -I -m unittest discover -s scripts/perf    (the verdict rules on made-up data; no containers)"""
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import collect  # noqa: E402
import verdict  # noqa: E402

LOAD = (0.0, 8100.0)  # 15 min warm-up and 2 h steady
IDLE = (8100.0, 9000.0)


def samples(value_of):
    return [(float(ts), value_of(ts)) for ts in range(0, 9001, 30)]


class Growth(unittest.TestCase):
    def test_a_memory_that_keeps_rising_fails(self):
        rising = samples(lambda ts: 100e6 + ts * 20e3)
        self.assertEqual(verdict.leak(rising, LOAD, IDLE)[0], 'FAIL')

    def test_flat_after_the_warm_up_passes(self):
        flat = samples(lambda ts: 100e6 + min(ts, 900) * 100e3 + (ts % 90) * 1e4)
        self.assertEqual(verdict.leak(flat, LOAD, IDLE)[0], 'PASS')

    def test_a_short_run_is_not_judged(self):
        self.assertEqual(verdict.leak(samples(lambda ts: ts), (0.0, 600.0), IDLE)[0], 'SKIP')

    def test_descriptors_left_open_fail(self):
        self.assertEqual(verdict.leak(samples(lambda ts: 40.0), LOAD, IDLE, baseline_fds=29)[0], 'FAIL')
        self.assertEqual(verdict.leak(samples(lambda ts: 39.0), LOAD, IDLE, baseline_fds=29)[0], 'PASS')


class Collecting(unittest.TestCase):
    def test_a_sample_that_fails_is_a_gap_and_the_next_one_is_kept(self):
        late = subprocess.TimeoutExpired(['docker', 'stats'], 120)
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stderr(io.StringIO()) as said, \
                mock.patch.object(collect, 'sample', side_effect=[late, {'db.size': 7}]):
            path = os.path.join(folder, 'resources.csv')
            collect.append(path, 'p')
            collect.append(path, 'p')
            with open(path) as handle:
                self.assertEqual([line.split(',', 1)[1] for line in handle], ['db.size,7\n'])
        self.assertIn('TimeoutExpired', said.getvalue())


def request(ts, method='GET', route='/v1/me', status=200, latency=5):
    return float(ts), method, route, status, latency


class Requests(unittest.TestCase):
    def test_only_the_expected_refusals_pass(self):
        expected = [request(1, status=409), request(2, 'POST', '/mcp', 429), request(100, status=503)]
        self.assertEqual(verdict.errors(expected, [(90.0, 110.0)], [])[0], 'PASS')
        for bad in (request(3, status=429), request(4, status=404), request(5, status=500)):
            self.assertEqual(verdict.errors([bad], [(90.0, 110.0)], [])[0], 'FAIL', bad)

    def test_a_route_over_its_budget_fails(self):
        self.assertEqual(verdict.latency_budget([request(n, latency=250) for n in range(30)], (0, 100))[0], 'FAIL')
        self.assertEqual(verdict.latency_budget([request(n, latency=150) for n in range(30)], (0, 100))[0], 'PASS')

    def test_a_slower_last_half_hour_fails(self):
        steady = (0.0, 7200.0)
        rows = [request(ts, latency=10 if ts < 5400 else 20) for ts in range(0, 7200, 10)]
        self.assertEqual(verdict.latency_trend(rows, steady)[0], 'FAIL')
        self.assertEqual(verdict.latency_trend([request(ts, latency=10) for ts in range(0, 7200, 10)], steady)[0], 'PASS')


class Delivery(unittest.TestCase):
    def test_a_backlog_left_after_the_load_fails(self):
        oldest = samples(lambda ts: 1.0)
        for left, expected in ((0.0, 'PASS'), (3.0, 'FAIL')):
            resources = {'receipts.oldest_s': oldest, 'receipts.pending': samples(lambda ts: left)}
            self.assertEqual(verdict.delivery(resources, (900.0, 8100.0), IDLE)[0], expected)


class Waits(unittest.TestCase):
    PAGE = """# TYPE penfii_build_info gauge
penfii_build_info{version="0.9.0"} 1
# TYPE penfii_db_lock_waiting gauge
penfii_db_lock_waiting 3
penfii_db_pool_probe_seconds_bucket{le="0.1"} 8
penfii_db_pool_probe_seconds_bucket{le="+Inf"} 10
penfii_db_pool_probe_seconds_sum 1.5
penfii_db_pool_probe_seconds_count 10
penfii_deliveries_due{consumer="search"} 7
penfii_deliveries_due{consumer="inbox"} 0
penfii_http_requests_total{group="work",class="2xx"} 12
"""

    def test_what_core_api_counted_is_told_and_never_fails(self):
        page = collect.metrics_of(self.PAGE)
        self.assertEqual(page['api.http_requests_total.work.2xx'], '12')
        self.assertNotIn(',', ''.join(page))
        result, detail = verdict.waits({name: [(0.0, float(value))] for name, value in page.items()})
        self.assertEqual(result, 'INFO')
        for part in ('2 of 10 connection probes', '150.0 ms', 'at most 3 connections', 'due: search 7'):
            self.assertIn(part, detail)
        self.assertEqual(verdict.waits({})[0], 'SKIP')


if __name__ == '__main__':
    unittest.main()
