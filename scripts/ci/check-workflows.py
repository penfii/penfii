#!/usr/bin/env python3
"""Reject a mapping key written twice in a workflow: GitHub refuses the whole file, PyYAML silently keeps the last.
Also reject a tool or image version that is written in several files and is not the same in all of them.

  python3 -I scripts/ci/check-workflows.py [FILE...]     (default: .github/workflows/*.yml, and the versions)
"""
import glob
import re
import sys

import yaml


class Strict(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        seen = set()
        for key, _ in node.value:
            if key.value in seen:
                raise yaml.constructor.ConstructorError(None, None, f'"{key.value}" is written twice', key.start_mark)
            seen.add(key.value)
        return super().construct_mapping(node, deep)


# What is pinned: every file that names it, with the pattern whose group is the version there. A file in which the
# pattern finds nothing fails too, so that a moved or rewritten pin is not silently left out.
PINS = {
    'Node': {
        '.github/workflows/ci.yml': r'node-version: (\S+)',
        'scripts/ci/common.sh': r'NODE_VERSION=(\S+)',
        'client/Makefile': r'node:([\d.]+)-',
        'docker/web/Dockerfile': r'FROM node:([\d.]+)-',
    },
    'PostgreSQL': {
        'docker/compose.yaml': r'image: postgres:(\S+)',
        'docker/install/compose.yaml': r'image: postgres:(\S+)',
        'server/Makefile': r'PG_IMAGE \?= postgres:(\S+)',
        'tools/mcp-bench/response-sizes.sh': r'PG_IMAGE:-postgres:([^}]+)\}',
    },
    'the object store': {
        'docker/compose.yaml': r'image: pgsty/silo:(\S+)',
        'docker/install/compose.yaml': r'image: pgsty/silo:(\S+)',
        'docs/development.md': r'pgsty/silo:(RELEASE\.[\w-]+) server',
    },
    'OpenSearch': {
        'docker/opensearch/Dockerfile': r'FROM opensearchproject/opensearch:([^\s@]+)',
        'server/Makefile': r'penfii-opensearch:(\S+)',
    },
    'Rust': {
        'server/rust-toolchain.toml': r'channel = "([^"]+)"',
        'docker/server/Dockerfile': r'FROM rust:([\d.]+)-',
    },
    'Caddy': {'docker/web/Dockerfile': r'(?:CADDY_VERSION=|FROM caddy:)([\d.]+)'},
    'Playwright': {
        'client/apps/e2e/package.json': r'"@playwright/test": "([^"]+)"',
        'client/apps/e2e/run.sh': r'playwright:v([\d.]+)-',
        'client/apps/e2e/runner/Dockerfile': r'FROM mcr\.microsoft\.com/playwright:v([\d.]+)-',
    },
}


def check_pins():
    for name, places in PINS.items():
        found = {}
        for path, pattern in places.items():
            with open(path, encoding='utf-8') as handle:
                versions = re.findall(pattern, handle.read())
            if not versions:
                sys.exit(f'{path}: no {name} version found')
            for version in versions:
                found.setdefault(version, []).append(path)
        if len(found) > 1:
            sys.exit(f'{name} is pinned at different versions: '
                     + '; '.join(f'{version} in {", ".join(paths)}' for version, paths in found.items()))
    print(f'ok: {len(PINS)} pinned versions are the same everywhere')


files = sys.argv[1:] or sorted(glob.glob('.github/workflows/*.yml'))
if not files:
    sys.exit('no workflow file found')
for path in files:
    try:
        with open(path, encoding='utf-8') as handle:
            yaml.load(handle, Strict)
    except yaml.YAMLError as error:
        sys.exit(f'{path}: {error}')
print(f'ok: {len(files)} workflow files, no key written twice')
if not sys.argv[1:]:
    check_pins()
