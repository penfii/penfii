#!/usr/bin/env python3
"""PFI-264: test data of one size, made through the API only, with `qa-perf-*` accounts.

  python3 -I scripts/perf/seed.py --profile S|M|L --run RUN_DIR      # RUN_DIR: of a `stack.sh up`

Writes RUN_DIR/state.json (ids and the throwaway sessions that load.py uses). The sizes are those of PFI-228's table;
L is an internal test size, not a published limit.
"""
import argparse
import os
import random
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import api  # noqa: E402

# heavy: (Projects, tickets each); the other Projects hold `light` tickets each.
PROFILES = {
    'S': dict(members=20, projects=20, heavy=(1, 200), light=5, columns=6, docs=500, channels=50,
              messages=5_000, comments=1_000, sockets=20),
    'M': dict(members=100, projects=100, heavy=(2, 1_000), light=5, columns=10, docs=2_000, channels=300,
              messages=20_000, comments=5_000, sockets=100),
    'L': dict(members=300, projects=300, heavy=(3, 3_000), light=5, columns=20, docs=5_000, channels=600,
              messages=100_000, comments=20_000, sockets=500),
}
WORDS = '회의 배포 검토 오류 fox lazy report schema 일정 문서'.split()


def say(*parts):
    print(time.strftime('%H:%M:%S'), *parts, flush=True)


def parallel(work, items, threads=16, label=''):
    done, lock, results = [0], threading.Lock(), []

    def one(item):
        result = work(item)
        with lock:
            done[0] += 1
            if label and done[0] % 5000 == 0:
                say(label, done[0])
        return result

    started = time.monotonic()
    with ThreadPoolExecutor(threads) as pool:
        results = list(pool.map(one, items))
    if label:
        say(label, 'done:', done[0], f'in {time.monotonic() - started:.0f} s')
    return results


def text(rnd, words=12):
    return ' '.join(rnd.choice(WORDS) for _ in range(words))


def seed(run, profile):
    size = PROFILES[profile]
    env = dict(line.split('=', 1) for line in open(os.path.join(run, 'env')).read().split())
    base = api.base_of(env['PENFII_PUBLIC_URL'])
    password = open(os.path.join(run, 'password')).read().strip()
    rnd = random.Random(264)
    owner = api.Client(base)
    owner.login('qa-perf-owner@example.test', password)
    workspace = owner.get('/v1/workspaces')[0]['id']

    def member(number):
        email = f'qa-perf-u{number:03d}@example.test'
        invited = owner.call('POST', f'/v1/workspaces/{workspace}/invitations',
                             {'email': email, 'role': 'MEMBER'}, expect=201)[1]
        client = api.Client(base)
        client.call('POST', '/v1/invitations/accept', {'token': invited['inviteToken'],
                    'displayName': f'QA perf {number:03d}', 'password': password}, expect=201)
        client.cookie = None
        client.login(email, password)
        return client

    members = parallel(member, range(1, size['members'] + 1), threads=4, label='accounts')
    everyone = [owner, *members]
    team = owner.call('POST', f'/v1/workspaces/{workspace}/teams', {'name': 'qa-perf-team', 'members': [
        {'userId': client.user_id, 'role': 'MANAGER' if client is owner else 'MEMBER'} for client in everyone]},
        expect=201)[1]['id']

    def channel(name, project=None):
        body = {'name': name, 'visibility': 'PUBLIC'}
        if project:
            body['projectId'] = project
        return owner.call('POST', f'/v1/workspaces/{workspace}/channels', body, expect=201)[1]['id']

    def project(number):
        heavy = number < size['heavy'][0]
        name = f'qa-perf-{"heavy" if heavy else "light"}-{number:03d}'
        prefix = ('H' if heavy else 'L') + ''.join(chr(65 + number // 26 ** place % 26) for place in (1, 0))
        made = owner.call('POST', f'/v1/workspaces/{workspace}/projects',
                          {'name': name, 'teamIds': [team], 'ticketPrefix': prefix}, expect=201)[1]['id']
        owner.call('PUT', f'/v1/projects/{made}/teams/{team}/participation', {'role': 'EDITOR'}, expect=204)
        return {'id': made, 'name': name, 'heavy': heavy}

    projects = parallel(project, range(size['projects']), threads=8, label='projects')
    heavy = [item for item in projects if item['heavy']]

    # The channels everybody reads and writes in: ten general ones and one of each heavy Project.
    shared = [channel(f'qa-perf-general-{number:02d}') for number in range(10)]
    for item in heavy:
        item['channel'] = channel(f'{item["name"]}-chat', item['id'])
        shared.append(item['channel'])
    light_projects = [item for item in projects if not item['heavy']]
    others = parallel(lambda number: channel(f'qa-perf-c{number:03d}', light_projects[number]['id']
                                             if number < len(light_projects) else None),
                      range(size['channels'] - len(shared)), threads=8, label='channels')
    parallel(lambda pair: pair[1].call('POST', f'/v1/channels/{pair[0]}/join', expect=200),
             [(found, client) for found in shared for client in members], label='joins of shared channels')
    readers = {found: [members[(index * 5 + step) % len(members)] for step in range(5)]
               for index, found in enumerate(others)}
    parallel(lambda pair: pair[1].call('POST', f'/v1/channels/{pair[0]}/join', expect=200),
             [(found, client) for found, clients in readers.items() for client in clients], label='joins of the others')

    hooks = []
    for found in shared[:2]:
        made = owner.call('POST', f'/v1/channels/{found}/webhooks',
                          {'name': 'qa-perf-hook', 'authMode': 'URL_SECRET', 'displayName': 'qa perf hook'}, expect=201)[1]
        hooks.append(made['secret'])

    for item in heavy:
        for number in range(size['columns']):
            workflow = owner.get(f'/v1/projects/{item["id"]}/workflow')
            states = workflow['states']
            if len(states) >= size['columns']:
                break
            owner.call('POST', f'/v1/projects/{item["id"]}/workflow/states', {
                'expectedWorkflowVersion': workflow['version'], 'name': f'qa 단계 {number:02d}',
                'category': 'IN_PROGRESS', 'position': len(states)}, expect=201)
        states = owner.get(f'/v1/projects/{item["id"]}/workflow')['states']
        item['states'] = [state['id'] for state in states if state['category'] not in ('DONE', 'CANCELED')]

    def ticket(job):
        number, item = job
        client = everyone[number % len(everyone)]
        body = {'title': f'qa ticket {number} {text(rnd, 4)}', 'hierarchyKind': 'TASK',
                'descriptionMd': text(rnd, 40), 'priority': rnd.choice(['LOW', 'MEDIUM', 'HIGH'])}
        if number % 3:
            body['assigneeId'] = rnd.choice(members).user_id
        made = client.call('POST', f'/v1/projects/{item["id"]}/tickets', body, expect=201)[1]
        # A new Ticket starts in the initial state: the others are reached by a move, as people reach them.
        target = rnd.choice(item['states']) if item.get('states') else made['statusId']
        if target != made['statusId']:
            client.call('POST', f'/v1/tickets/{made["id"]}/commands/move',
                        {'expectedRevision': made['revisionNo'], 'statusId': target}, expect=200)
        return item['id'], made['id']

    jobs = [item for item in heavy for _ in range(size['heavy'][1])]
    jobs += [item for item in light_projects for _ in range(size['light'])]
    rnd.shuffle(jobs)
    tickets = {}
    for project_id, ticket_id in parallel(ticket, list(enumerate(jobs)), label='tickets'):
        tickets.setdefault(project_id, []).append(ticket_id)

    docs, docs_lock = [], threading.Lock()

    def doc(number):
        body = {'title': f'qa doc {number}', 'visibility': 'WORKSPACE', 'contentMd': f'# qa\n\n{text(rnd, 60)}\n'}
        with docs_lock:
            if docs and rnd.random() < 0.85:
                body['parentId'] = rnd.choice(docs[-400:])
        made = everyone[number % len(everyone)].call('POST', f'/v1/workspaces/{workspace}/docs', body, expect=201)[1]
        with docs_lock:
            docs.append(made['id'])

    parallel(doc, range(size['docs']), threads=8, label='docs')

    def message(number):
        if rnd.random() < 0.7:
            found, client = rnd.choice(shared), rnd.choice(members)
        else:
            found = rnd.choice(others)
            client = rnd.choice(readers[found])
        client.call('POST', f'/v1/conversations/{found}/messages', {'bodyMd': f'qa message {number} {text(rnd)}'},
                    expect=201)

    parallel(message, range(size['messages']), label='messages')
    every_ticket = [ticket_id for found in tickets.values() for ticket_id in found]
    parallel(lambda number: everyone[number % len(everyone)].call(
        'POST', f'/v1/tickets/{rnd.choice(every_ticket)}/comments',
        {'bodyMd': f'qa comment {number} {text(rnd)}'}, expect=201), range(size['comments']), label='comments')

    api.save_json(os.path.join(run, 'state.json'), {
        'profile': profile, 'size': size, 'base': base, 'workspace': workspace, 'team': team,
        'owner': {'id': owner.user_id, 'cookie': owner.cookie},
        'members': [{'id': client.user_id, 'cookie': client.cookie} for client in members],
        'heavy': [{**item, 'tickets': tickets[item['id']]} for item in heavy],
        'light': [{'id': item['id'], 'tickets': tickets.get(item['id'], [])} for item in light_projects],
        'channels': shared, 'docs': docs, 'hooks': hooks})
    say('seeded', profile)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', choices=PROFILES, required=True)
    parser.add_argument('--run', required=True)
    arguments = parser.parse_args()
    seed(arguments.run, arguments.profile)
