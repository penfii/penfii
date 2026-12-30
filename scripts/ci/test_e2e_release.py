"""python3 -I scripts/ci/test_e2e_release.py    (a throwaway repository and a stub runner; no containers, no browsers)"""
import contextlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import e2e_release  # noqa: E402

# Stands for run.sh: writes the run record a real run of this engine and shard would.
STUB = '''#!/usr/bin/env python3
import json, os, subprocess, sys
git = lambda what: subprocess.check_output(['git', 'rev-parse', what], text=True).strip()
folder = os.environ['E2E_ARTIFACTS_FILE'] + '.run'
os.makedirs(folder)
open(os.environ['E2E_ARTIFACTS_FILE'], 'w').write(folder)
shard = int(sys.argv[1].split('=')[1].split('/')[0])
engine = os.environ['E2E_BROWSERS']
bad = os.environ.get('STUB_FAIL') == f'{engine}-{shard}'
json.dump({'status': 'failed' if bad else 'passed', 'failures': [{}] if bad else [], 'unexplainedSkips': [],
           'source': {'commit': git('HEAD'), 'tree': git('HEAD^{tree}'), 'working_tree': git('HEAD^{tree}'), 'profile': 'default'},
           'arguments': ['test', sys.argv[1]], 'shard': {'current': shard, 'total': 2},
           'engines': [{'engine': engine}], 'totals': {engine: {'passed': 3}}}, open(folder + '/run.json', 'w'))
open(os.environ['STUB_LOG'], 'a').write(f'{engine}-{shard}\\n')
sys.exit(1 if bad else 0)
'''


class Release(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = f'{temporary.name}/repo'
        self.stub = f'{temporary.name}/run.sh'
        os.environ['STUB_LOG'] = f'{temporary.name}/ran'
        self.addCleanup(os.environ.pop, 'STUB_FAIL', None)
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, number, signal.getsignal(number))
        with open(self.stub, 'w') as handle:
            handle.write(STUB)
        os.chmod(self.stub, 0o755)
        os.makedirs(self.root)
        self.git('init', '-q')
        self.commit('one')
        previous = os.getcwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, previous)

    def git(self, *args):
        subprocess.run(['git', '-C', self.root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', *args], check=True)

    def commit(self, text):
        with open(f'{self.root}/file', 'w') as handle:
            handle.write(text)
        self.git('add', 'file')
        self.git('commit', '-qm', text)

    def call(self, function, *args):
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(out):
            return function(self.root, *args), out.getvalue()

    def record(self, name):
        return f'{e2e_release.records_dir(self.root, e2e_release.git(self.root, "rev-parse", "HEAD"))}/{name}.json'

    def change(self, name, edit):
        kept = e2e_release.load(self.record(name))
        edit(kept['run'])
        with open(self.record(name), 'w') as handle:
            json.dump(kept, handle)

    def assert_refused(self, why, *args):
        code, out = self.call(e2e_release.status, *args)
        self.assertEqual(code, 1, out)
        self.assertIn(why, out)

    def test_three_engines_in_two_shards_pass(self):
        self.assert_refused('not run')
        code, out = self.call(e2e_release.run, self.stub)
        self.assertEqual(code, 0, out)
        with open(os.environ['STUB_LOG']) as handle:
            self.assertEqual(handle.read().split(), ['chromium-1', 'chromium-2', 'firefox-1', 'firefox-2', 'webkit-1', 'webkit-2'])
        self.assertEqual(self.call(e2e_release.status)[0], 0)

    def test_a_failure_is_not_run_again_and_refuses(self):
        os.environ['STUB_FAIL'] = 'firefox-2'
        self.assertEqual(self.call(e2e_release.run, self.stub)[0], 1)
        with open(os.environ['STUB_LOG']) as handle:
            self.assertEqual(handle.read().split().count('firefox-2'), 1)
        self.assert_refused('failed (failed, run.sh exit 1, 1 failures)')

    def test_another_tree_is_refused(self):
        self.call(e2e_release.run, self.stub)
        self.commit('two')
        self.assert_refused('not run')
        self.assertEqual(self.call(e2e_release.status, 'HEAD~1')[0], 0)
        self.git('checkout', '-q', 'HEAD~1')
        with open(f'{self.root}/file', 'w') as handle:
            handle.write('edited')
        self.assert_refused('uncommitted changes')
        self.assertEqual(self.call(e2e_release.run, self.stub)[0], 2)
        self.git('checkout', '-q', 'file')
        self.change('webkit-1', lambda run: run['source'].update(working_tree='0' * 40))
        self.assert_refused('ran tree 0000')

    def test_a_partial_set_is_refused(self):
        self.call(e2e_release.run, self.stub)
        os.remove(self.record('webkit-2'))
        self.assert_refused('webkit 2/2  not run')
        self.call(e2e_release.run, self.stub)
        self.change('chromium-1', lambda run: run.update(arguments=['test', '--shard=1/2', 'chat']))
        self.assert_refused('not the whole shard 1/2')
        self.call(e2e_release.run, self.stub)
        self.change('chromium-1', lambda run: run.update(engines=[], totals={}))
        self.assert_refused('engines that ran tests: none')


if __name__ == '__main__':
    unittest.main()
