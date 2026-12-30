#!/usr/bin/env python3
"""The release end-to-end run and its record (docs/development.md, "Release run").

    python3 -I scripts/ci/e2e_release.py run            (make e2e-release)
    python3 -I scripts/ci/e2e_release.py status [REF]   (make e2e-status [REF=...])

`run` runs client/apps/e2e/run.sh once for each engine and shard on the committed HEAD and keeps each run's record in
<git dir>/penfii-e2e/<commit>/. Nothing is run again by itself; a new `run` starts over. `status` passes only when every
engine and shard of REF's commit and tree has a passing record.
"""
import json
import os
import shutil
import signal
import subprocess
import sys

ENGINES = ('chromium', 'firefox', 'webkit')
SHARDS = 2


def git(root, *args):
    return subprocess.run(['git', '-C', root, *args], check=True, capture_output=True, text=True).stdout.strip()


def records_dir(root, commit):
    return os.path.join(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'penfii-e2e', commit)


def dirty(root):
    return bool(git(root, 'status', '--porcelain'))


def problems(record, engine, shard, commit, tree):
    """Why one kept record does not prove this engine and shard of this commit; empty when it does."""
    if record is None:
        return ['not run']
    run = record.get('run')
    if not run:
        return [f'no run record (run.sh exit {record.get("exit")})']
    found = []
    source = run.get('source', {})
    if source.get('commit') != commit:
        found.append(f'ran commit {source.get("commit")}')
    if source.get('tree') != tree or source.get('working_tree') != tree:
        found.append(f'ran tree {source.get("working_tree")}, the commit has {tree}')
    if record.get('exit') != 0 or run.get('status') != 'passed' or run.get('failures') or run.get('unexplainedSkips'):
        found.append(f'failed ({run.get("status")}, run.sh exit {record.get("exit")}, {len(run.get("failures", []))} failures)')
    # A run narrowed to some specs, projects or another stack is not the release run.
    if run.get('arguments') != ['test', f'--shard={shard}/{SHARDS}'] or run.get('shard') != {'current': shard, 'total': SHARDS}:
        found.append(f'not the whole shard {shard}/{SHARDS}: {" ".join(run.get("arguments", []))}')
    if source.get('profile') != 'default':
        found.append(f'stack profile {source.get("profile")}')
    ran = {item.get('engine') for item in run.get('engines', [])}
    if engine not in ran or not any(total.get('passed') for total in run.get('totals', {}).values()):
        found.append(f'engines that ran tests: {", ".join(sorted(filter(None, ran))) or "none"}')
    return found


def load(path):
    try:
        with open(path) as handle:
            return json.load(handle)
    except (FileNotFoundError, ValueError):
        return None


def status(root, ref='HEAD'):
    commit = git(root, 'rev-parse', '--verify', f'{ref}^{{commit}}')
    tree = git(root, 'rev-parse', f'{commit}^{{tree}}')
    folder = records_dir(root, commit)
    failed = []
    for engine in ENGINES:
        for shard in range(1, SHARDS + 1):
            found = problems(load(f'{folder}/{engine}-{shard}.json'), engine, shard, commit, tree)
            print(f'  {engine} {shard}/{SHARDS}  {"; ".join(found) or "pass"}')
            failed += found
    print(f'commit {commit} tree {tree}')
    if ref == 'HEAD' and dirty(root):
        failed.append('uncommitted changes')
        print('NOT VERIFIED: the working tree has uncommitted changes that no record covers', file=sys.stderr)
    if failed:
        print(f'NOT VERIFIED: records in {folder}', file=sys.stderr)
        return 1
    print('release E2E: PASS for this commit and tree')
    return 0


def run(root, runner=None):
    if dirty(root):
        print('not run: commit or remove the uncommitted changes first; the record is for a commit', file=sys.stderr)
        return 2
    commit = git(root, 'rev-parse', 'HEAD')
    folder = records_dir(root, commit)
    shutil.rmtree(folder, ignore_errors=True)
    os.makedirs(folder, mode=0o700)
    runner = runner or os.path.join(root, 'client/apps/e2e/run.sh')
    stopped, child = [], []

    def stop(number, _frame):
        stopped.append(number)
        for process in child:   # an interrupt of the terminal has reached run.sh already; it removes its own stack
            if number != signal.SIGINT:
                process.send_signal(number)

    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, stop)
    for engine in ENGINES:
        for shard in range(1, SHARDS + 1):
            where = f'{folder}/{engine}-{shard}.path'
            environment = {**os.environ, 'E2E_BROWSERS': engine, 'E2E_STACK_PROFILE': 'default', 'E2E_RUNNER': 'docker',
                           'E2E_ARTIFACTS_FILE': where}
            print(f'== release E2E: {engine} {shard}/{SHARDS}', flush=True)
            process = subprocess.Popen([runner, f'--shard={shard}/{SHARDS}'], env=environment)
            child[:] = [process]
            code = process.wait()
            artifacts = None
            if os.path.exists(where):
                with open(where) as handle:
                    artifacts = handle.read().strip()
                os.remove(where)
            with open(f'{folder}/{engine}-{shard}.json', 'w') as handle:
                json.dump({'exit': code, 'artifacts': artifacts,
                           'run': load(f'{artifacts}/run.json') if artifacts else None}, handle, indent=1)
            if stopped:
                print('release E2E: stopped', file=sys.stderr)
                return 130
    return status(root)


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if argv == ['run']:
        return run(root)
    if argv[:1] == ['status'] and len(argv) <= 2:
        return status(root, *argv[1:])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
