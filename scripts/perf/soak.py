#!/usr/bin/env python3
"""PFI-264: one command for a whole run: stack, seed, mixed load, idle watch, faults, verdict, clean-up.

  python3 -I scripts/perf/soak.py --profile L                  # 15 min warm-up, 2 h steady, 15 min idle, faults
  python3 -I scripts/perf/soak.py --profile L --duration 10m   # a short run; rules that need a long one are SKIP

PERF_SERVER_CPUS (0-3) are the server's CPUs, PERF_LOAD_CPUS (4-7) the generator's. The settings of stack.sh apply.
The run directory (scripts/perf/runs/<profile>-<time>) keeps the files and the verdict; the stack is removed unless
--keep is given.
"""
import argparse
import os
import platform
import re
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import api  # noqa: E402
import collect  # noqa: E402


def cpus(text):
    out = set()
    for part in text.split(','):
        first, _, last = part.partition('-')
        out.update(range(int(first), int(last or first) + 1))
    return out


def seconds(text):
    found = re.fullmatch(r'(\d+)([smh]?)', text)
    if not found:
        raise argparse.ArgumentTypeError(f'{text!r}: a number of seconds, or with s, m or h')
    return int(found[1]) * {'': 1, 's': 1, 'm': 60, 'h': 3600}[found[2]]


def say(*parts):
    print(time.strftime('%H:%M:%S'), *parts, flush=True)


def step(script, *arguments):
    subprocess.run([sys.executable, '-I', os.path.join(HERE, script), *arguments], check=True)


def stack(*arguments, **options):
    return subprocess.run([os.path.join(HERE, 'stack.sh'), *arguments], check=True, **options)


def machine():
    model = next((line.split(':', 1)[1].strip() for line in open('/proc/cpuinfo') if line.startswith('model name')), '?')
    memory = int(open('/proc/meminfo').readline().split()[1]) // 1024
    return {'cpu': model, 'cpus': os.cpu_count(), 'memoryMiB': memory, 'kernel': platform.release(), 'load1': os.getloadavg()[0]}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--profile', choices=['S', 'M', 'L'], required=True)
    parser.add_argument('--duration', type=seconds, help='a short run: this steady load, 1 min warm-up and idle, 30 s outages')
    parser.add_argument('--warmup', type=seconds, default=900)
    parser.add_argument('--steady', type=seconds, default=7200)
    parser.add_argument('--idle', type=seconds, default=900)
    parser.add_argument('--outage', type=seconds, default=300)
    parser.add_argument('--no-faults', action='store_true')
    parser.add_argument('--keep', action='store_true')
    options = parser.parse_args()
    if options.duration:
        options.warmup, options.steady, options.idle, options.outage = 60, options.duration, 60, 30

    run = os.path.join(HERE, 'runs', f'{options.profile.lower()}-{time.strftime("%Y%m%d-%H%M%S")}')
    server_cpus = os.environ.setdefault('PERF_SERVER_CPUS', '0-3')
    load_cpus = os.environ.get('PERF_LOAD_CPUS', '4-7')
    if cpus(server_cpus) & cpus(load_cpus):
        sys.exit('PERF_SERVER_CPUS and PERF_LOAD_CPUS must not overlap')
    os.sched_setaffinity(0, cpus(load_cpus))
    os.makedirs(run)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    meta = {'profile': options.profile, 'machine': machine(), 'serverCpus': server_cpus, 'loadCpus': load_cpus,
            'dbMaxConnections': 10, 'commit': subprocess.run(['git', '-C', HERE, 'describe', '--always', '--dirty'],
                                                             capture_output=True, text=True).stdout.strip()}
    phases, collector, code = {}, None, 1
    try:
        say('run', run)
        stack('up', run)
        step('seed.py', '--profile', options.profile, '--run', run)
        project = collect.project_of(run)
        images = subprocess.run(['docker', 'ps', '--filter', f'label=com.docker.compose.project={project}',
                                 '--format', '{{.Image}}'], check=True, capture_output=True, text=True).stdout.split()
        meta['images'] = sorted(images)
        meta['baselineFds'] = int(collect.sample(project)['fds.core-api'])
        api.save_json(os.path.join(run, 'meta.json'), meta)
        collector = subprocess.Popen([sys.executable, '-I', os.path.join(HERE, 'collect.py'), '--run', run])

        say(f'mixed: {options.warmup} s warm-up, {options.steady} s steady')
        start = time.time()
        step('load.py', '--scenario', 'mixed', '--run', run, '--warmup', str(options.warmup), '--steady', str(options.steady))
        stopped = time.time()
        phases = {'load': [start, stopped], 'steady': [start + options.warmup, stopped], 'idle': [stopped, stopped + options.idle]}
        say(f'idle: {options.idle} s')
        time.sleep(options.idle)
        collect.append(os.path.join(run, 'resources.csv'), project)
        phases['idle'][1] = time.time()
        if not options.no_faults:
            say('faults')
            step('load.py', '--scenario', 'faults', '--run', run, '--outage', str(options.outage))
    finally:
        if collector:
            collector.terminate()
            collector.wait(150)
        if os.path.exists(os.path.join(run, 'meta.json')):
            api.save_json(os.path.join(run, 'phases.json'), phases)
            with open(os.path.join(run, 'core-api.log'), 'wb') as handle:
                stack('dc', run, 'logs', '--no-color', '--no-log-prefix', 'core-api', stdout=handle)
            code = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'verdict.py'), run]).returncode
        if options.keep:
            say('kept: remove it with', f'{HERE}/stack.sh down {run}')
        elif os.path.exists(os.path.join(run, 'env')):
            stack('down', run)
    say('files and verdict in', run)
    sys.exit(code)


if __name__ == '__main__':
    main()
