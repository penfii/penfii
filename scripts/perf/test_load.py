"""Who the scenarios write as, on made-up state: a limit of requests per person (PFI-230) makes it part of the result."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import load  # noqa: E402

MEMBERS = [{'id': f'u{number}', 'cookie': f'c{number}'} for number in range(30)]


class Asked(Exception):
    """Stops a scenario where it would start its writers."""


def writers_of(scenario):
    world = mock.Mock(workspace='w', state={'members': MEMBERS, 'heavy': [{'id': 'p'}]})
    with mock.patch.object(load, 'World', return_value=world), mock.patch.object(load, '_victim'), \
            mock.patch.object(load, '_writers', side_effect=Asked) as writers, \
            mock.patch.object(load.multiprocessing, 'Process'):
        try:
            scenario()
        except Asked:
            pass
    return [account['id'] for account in writers.call_args.args[1]]


class WhoWrites(unittest.TestCase):
    def test_a_burst_is_as_many_people_as_writers(self):
        self.assertEqual(writers_of(lambda: load.burst('run', 20, 1, 30)), [f'u{number}' for number in range(20)])

    def test_the_writes_of_an_abuse_are_the_abusers_own(self):
        self.assertEqual(writers_of(lambda: load.abuse('run', 20)), ['u0'] * 20)


if __name__ == '__main__':
    unittest.main()
