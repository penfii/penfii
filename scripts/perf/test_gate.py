"""python3 -I -m unittest discover -s scripts/perf    (the gate's rules on made-up data; no containers)"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gate  # noqa: E402


def runs(build, values, case='same', errors=None):
    return [{'build': build, 'case': case, 'rps': value, 'errors': dict(errors or {}) if index == 0 else {}}
            for index, value in enumerate(values)]


def outcome(base, new, **more):
    return gate.judge(runs('base', base) + runs('new', new, **more), 'base', 'new', ['same'])[0]


class Judge(unittest.TestCase):
    def test_the_median_may_be_a_tenth_lower_and_no_more(self):
        self.assertEqual(outcome([300] * 6, [270] * 6), 'PASS')
        self.assertEqual(outcome([300] * 6, [269.9] * 6), 'FAIL')

    def test_every_case_is_judged(self):
        found = (runs('base', [300] * 6) + runs('new', [300] * 6) +
                 runs('base', [100] * 6, 'one') + runs('new', [80] * 6, 'one'))
        verdict, rows = gate.judge(found, 'base', 'new', ['same', 'one'])
        self.assertEqual(verdict, 'FAIL')
        self.assertEqual([round(row['ratio'], 2) for row in rows], [1.0, 0.8])

    def test_one_error_of_the_candidate_fails_a_fast_build(self):
        self.assertEqual(outcome([300] * 6, [400] * 6, errors={'500': 1}), 'FAIL')

    def test_an_error_of_the_baseline_makes_the_bundle_invalid(self):
        found = runs('base', [300] * 6, errors={'500': 1}) + runs('new', [300] * 6)
        self.assertEqual(gate.judge(found, 'base', 'new', ['same'])[0], 'INVALID')

    def test_two_speeds_of_either_build_are_invalid_not_failed(self):
        self.assertEqual(outcome([320, 320, 190, 320, 320, 320], [300] * 6), 'INVALID')
        self.assertEqual(outcome([300] * 6, [320, 190, 190, 190, 190, 320]), 'INVALID')
        self.assertEqual(outcome([260, 200, 200, 200, 200, 200], [200] * 6), 'PASS')  # exactly 1.3

    def test_a_missing_or_dead_run_is_invalid(self):
        self.assertEqual(outcome([300] * 6, [300] * 5), 'INVALID')
        self.assertEqual(outcome([300] * 6, [300] * 5 + [0]), 'INVALID')


class IdleProject(unittest.TestCase):
    """An idle project's containers do not block; their CPU does."""

    def setUp(self):
        self.addCleanup(setattr, gate, 'sh', gate.sh)
        self.percent = ['10.00%', '14.00%']

        def docker(args, **more):
            if args[1] == 'ps':
                out = 'penfii-qa072-web-1\tpenfii-qa072\npenfii-qa072-pg-1\tpenfii-qa072\nv090-x-pg\t\n'
            else:
                out = ''.join(f'{name}\t{value}\n' for name, value in zip(args[-2:], self.percent))
            return type('Done', (), {'stdout': out})

        gate.sh = docker

    def test_only_its_containers_are_let_through(self):
        self.assertEqual(len(gate.foreign('gate')), 3)
        self.assertEqual(gate.foreign('gate', ['penfii-qa072']), ['v090-x-pg'])

    def test_its_containers_together_may_use_a_quarter_of_a_cpu(self):
        self.assertEqual(gate.not_idle(gate.idle_cpu(['penfii-qa072'])), [])
        self.percent = ['10.00%', '15.10%']
        used = gate.idle_cpu(['penfii-qa072'])
        self.assertEqual(used, {'penfii-qa072': 0.251})
        self.assertEqual(len(gate.not_idle(used)), 1)


class Order(unittest.TestCase):
    def test_the_builds_take_turns_and_every_case_has_six_runs_of_each(self):
        found = gate.schedule(['base', 'new'], ['one', 'same'])
        self.assertEqual(len(found), 24)
        same = [build for _, case, build in found if case == 'same']
        self.assertEqual(same[:4], ['base', 'new', 'new', 'base'])
        self.assertEqual(same.count('new'), 6)

    def test_a_rerun_starts_with_the_other_build(self):
        self.assertEqual(gate.schedule(['base', 'new'], ['same'], reverse=True)[0][2], 'new')


class Reruns(unittest.TestCase):
    def play(self, outcomes, started=()):
        orders, times = [], list(started)

        def measure(reverse):
            orders.append(reverse)
            return outcomes[len(orders) - 1]

        return gate.decide(measure, times, now=lambda: 1000.0), orders, times

    def test_a_pass_is_measured_once(self):
        self.assertEqual(self.play(['PASS'])[:2], (['PASS'], [False]))

    def test_a_failure_or_an_invalid_bundle_is_measured_once_more_reversed_and_no_third_time(self):
        for first in ('FAIL', 'INVALID'):
            self.assertEqual(self.play([first, 'FAIL'])[:2], ([first, 'FAIL'], [False, True]))

    def test_three_bundles_are_the_limit(self):
        found, _, times = self.play(['FAIL', 'FAIL'], started=[990.0, 995.0])
        self.assertEqual((found, len(times)), (['FAIL'], 3))
        self.assertEqual(self.play(['PASS'], started=[990.0, 991.0, 992.0])[0], [])

    def test_after_a_day_it_stops(self):
        self.assertIsNone(gate.refused([0.0], 24 * 3600))
        self.assertIn('day', gate.refused([0.0], 24 * 3600 + 1))

    def test_the_worst_candidate_is_the_bundle_outcome(self):
        self.assertEqual(gate.worst(['PASS', 'FAIL', 'INVALID']), 'INVALID')
        self.assertEqual(gate.worst(['PASS', 'FAIL']), 'FAIL')


class Settings(unittest.TestCase):
    def test_candidates(self):
        self.assertEqual(gate.parse_candidate('C=commit:22f97e76'), ('C', 'commit:22f97e76'))
        self.assertEqual(gate.parse_candidate('release:0.8.0'), ('release-0-8-0', 'release:0.8.0'))
        self.assertEqual(gate.parse_candidate('images:a:1,b:1,c:1')[1], 'images:a:1,b:1,c:1')
        for wrong in ('HEAD', 'images:a,b', 'base=commit:x'):
            with self.assertRaises(SystemExit):
                gate.parse_candidate(wrong)

    def test_the_server_and_the_load_get_different_l3_groups(self):
        groups = [[0, 1, 4, 5], [2, 3, 6, 7]]
        self.assertEqual(gate.cpu_sets(groups, list(range(8))), ([0, 1, 4, 5], [2, 3, 6, 7]))
        self.assertEqual(gate.cpu_sets([list(range(8))], list(range(8))), ([0, 1, 2, 3], [4, 5, 6, 7]))
        self.assertEqual(gate.cpu_list('0-2,8,10-11'), [0, 1, 2, 8, 10, 11])

    def test_every_build_gets_the_same_placement(self):
        def placed(images):
            return gate.override({'images': images}, [0, 1], 1234, None)

        release = placed(None)
        built = placed({'core-api': 'c', 'web': 'w', 'opensearch': 'o'})
        self.assertEqual(release, '\n'.join(line for line in built.split('\n') if 'image:' not in line))


if __name__ == '__main__':
    unittest.main()
