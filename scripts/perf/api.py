"""A small client of a disposable Penfii stack for seed.py and load.py: one keep-alive connection per thread, a session
cookie, the MCP gateway and its OAuth grant. Loopback only. Standard library only."""
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
import uuid

_ID = re.compile(r'/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d+)(?=/|$)')


def base_of(url):
    """The origin, refused unless it is a loopback one: these tools create accounts and data and put load on the server."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', 'localhost', '::1') or not parsed.port:
        raise SystemExit(f'BASE must be http://127.0.0.1:<port> of a disposable stack, not {url!r}')
    return f'http://{parsed.netloc}'


def template(path):
    """The route shape of a path: ids and the query are removed (webhook secrets too)."""
    path = path.split('?', 1)[0]
    return '/v1/hooks/{}' if path.startswith('/v1/hooks/') else _ID.sub('/{}', path)


class Failed(Exception):
    def __init__(self, method, path, status, body):
        super().__init__(f'{method} {template(path)} -> {status} {str(body)[:300]}')
        self.status, self.body = status, body


class Client:
    """`record(ts, method, route, status, ms)` is called for every request; status 0 means no answer."""

    def __init__(self, base, record=None, cookie=None):
        self.base = base_of(base)
        self.record = record
        self.cookie = cookie
        self.user_id = None
        self._local = threading.local()

    def _connection(self):
        found = getattr(self._local, 'connection', None)
        if found is None:
            parsed = urllib.parse.urlparse(self.base)
            found = self._local.connection = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=60)
        return found

    def raw(self, method, path, body=None, headers=None):
        """(status, headers, bytes). One attempt; a kept-alive connection the server closed meanwhile is reopened once
        before anything was sent on it again only for a read, so that no write is ever sent twice."""
        headers = dict(headers or {})
        started = time.monotonic()
        wall = time.time()
        for attempt in (1, 2):
            connection = self._connection()
            reused = connection.sock is not None
            try:
                connection.request(method, path, body, headers)
                response = connection.getresponse()
                data = response.read()
                status, answer = response.status, response.headers
                break
            except (OSError, http.client.HTTPException) as error:
                connection.close()
                if attempt == 1 and reused and method == 'GET':
                    continue
                status, answer, data = 0, {}, repr(error).encode()
                break
        if self.record:
            self.record(wall, method, template(path), status, round((time.monotonic() - started) * 1000, 1))
        return status, answer, data

    def call(self, method, path, body=None, expect=None, headers=None):
        """(status, parsed body). With `expect`, any other status raises Failed."""
        sent = {'X-Penfii-Client': '1', **(headers or {})}
        if self.cookie:
            sent['Cookie'] = self.cookie
        if method != 'GET':
            sent.setdefault('Idempotency-Key', str(uuid.uuid4()))
        data = body
        if body is not None and not isinstance(body, bytes):
            data = json.dumps(body).encode()
            sent['Content-Type'] = 'application/json'
        status, answer, raw = self.raw(method, path, data, sent)
        cookie = answer.get('set-cookie') if answer else None
        if cookie and cookie.startswith('penfii_session='):
            self.cookie = cookie.split(';', 1)[0]
        try:
            parsed = json.loads(raw) if raw else None
        except ValueError:
            parsed = raw
        if expect is not None and status != expect:
            raise Failed(method, path, status, parsed)
        return status, parsed

    def get(self, path):
        return self.call('GET', path, expect=200)[1]

    def login(self, email, password):
        body = self.call('POST', '/v1/session/login', {'email': email, 'password': password}, expect=200)[1]
        self.user_id = self.get('/v1/me')['id']
        return body


SCOPES = ['workspace:read', 'member:read', 'search:read', 'project:read', 'ticket:read', 'ticket:write', 'plan:read', 'doc:read',
          'conversation:read', 'conversation:write']


class Agent:
    """An MCP client of one person with its own OAuth grant: dynamic registration, consent and PKCE through the API."""

    def __init__(self, person, record=None):
        """`person` is a signed-in Client; the consent is given with its session."""
        self.http = Client(person.base, record)
        base = person.base
        redirect = f'{base}/perf-callback'
        status, _, raw = self.http.raw('POST', '/oauth/register', json.dumps(
            {'client_name': 'qa-perf-agent', 'redirect_uris': [redirect], 'token_endpoint_auth_method': 'none'}).encode(),
            {'Content-Type': 'application/json'})
        if status != 201:
            raise Failed('POST', '/oauth/register', status, raw)
        self.client_id = json.loads(raw)['client_id']
        verifier = secrets.token_urlsafe(32)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
        query = urllib.parse.urlencode({'response_type': 'code', 'client_id': self.client_id, 'redirect_uri': redirect,
                                        'scope': ' '.join(SCOPES), 'state': 'perf', 'code_challenge': challenge,
                                        'code_challenge_method': 'S256', 'resource': f'{base}/mcp'})
        status, answer, raw = self.http.raw('GET', f'/oauth/authorize?{query}')
        found = urllib.parse.parse_qs(urllib.parse.urlparse(answer.get('location') or '').query)
        if 'request' not in found:
            raise Failed('GET', '/oauth/authorize', status, raw)
        decided = person.call('POST', f"/v1/oauth/requests/{found['request'][0]}/decision",
                              {'approve': True, 'scopes': SCOPES}, expect=200)[1]
        code = urllib.parse.parse_qs(urllib.parse.urlparse(decided['redirectTo']).query)['code'][0]
        self._token({'grant_type': 'authorization_code', 'code': code, 'redirect_uri': redirect,
                     'code_verifier': verifier, 'resource': f'{base}/mcp'})

    def _token(self, form):
        form['client_id'] = self.client_id
        status, _, raw = self.http.raw('POST', '/oauth/token', urllib.parse.urlencode(form).encode(),
                                       {'Content-Type': 'application/x-www-form-urlencoded'})
        if status != 200:
            raise Failed('POST', '/oauth/token', status, raw)
        body = json.loads(raw)
        self.access = body['access_token']
        self.refresh = body['refresh_token']
        self.expires = time.monotonic() + body['expires_in']

    def tool(self, name, arguments):
        """(HTTP status, is_error, structured result). One thread per agent: the token is refreshed before it expires."""
        if time.monotonic() > self.expires - 60:
            self._token({'grant_type': 'refresh_token', 'refresh_token': self.refresh})
        body = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': name, 'arguments': arguments, '_meta': {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': {'name': 'qa-perf-agent', 'version': '1'},
            'io.modelcontextprotocol/clientCapabilities': {}}}}
        status, _, raw = self.http.raw('POST', '/mcp', json.dumps(body).encode(), {
            'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name,
            'Authorization': f'Bearer {self.access}'})
        text = raw.decode(errors='replace')
        if text.startswith(('event:', 'data:')):
            text = [part[5:].strip() for part in text.splitlines() if part.startswith('data:')][-1]
        try:
            answer = json.loads(text)
        except ValueError:
            return status, True, text[:300]
        result = answer.get('result')
        if result is None:
            return status, True, answer.get('error')
        return status, bool(result.get('isError')), result.get('structuredContent', result.get('content'))


def load_json(path):
    with open(path) as handle:
        return json.load(handle)


def save_json(path, value):
    """Written beside and moved over, so that a reader never sees half a file. Private: it holds throwaway credentials."""
    temporary = f'{path}.tmp'
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as handle:
        json.dump(value, handle)
    os.replace(temporary, path)
