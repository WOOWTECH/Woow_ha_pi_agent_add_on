"""Read the actual installed s6 runtime and CLI; no model turns or authentication."""
import json
import os
from pathlib import Path
import selectors
import subprocess
import time
import urllib.request

assert os.getuid() == 0
data = Path('/data/pi-agent')
for attempt in range(90):
    try:
        with urllib.request.urlopen('http://127.0.0.1:30141/api/home', timeout=1) as reply:
            assert reply.status == 200
        break
    except (OSError, AssertionError):
        time.sleep(1)
else:
    raise AssertionError('installed s6 Pi Web did not become healthy')

# docker exec can start while PID 1 is still preparing the loopback fixture.
# A healthy real service proves prepare/seed and root init have completed;
# only then read the mandatory manifest (also on the non-reseeded restart).
manifest = json.loads(Path('/data/.ha-nonroot-manifest.json').read_text())
audit = json.loads(Path('/tmp/ha-supervisor-requests.json').read_text())
assert any(r == dict(method='GET', path='/addons/self/options/config', status=200) for r in audit), 'real base config dependency must execute'
assert any(r == dict(method='POST', path='/addons/self/options', status=200) for r in audit), 'root bootstrap must retain Supervisor integration'
assert not any(r['status'] != 200 for r in audit), audit

services = {}
for entry in Path('/proc').iterdir():
    if not entry.name.isdecimal():
        continue
    try:
        command = (entry / 'cmdline').read_bytes().replace(b'\0', b' ').decode()
        for name in ('/usr/local/lib/pi-paseo-ha/launch.mjs', '/usr/local/lib/pi-omnigent-ha/launch.mjs', 'next-server'):
            if name in command and not command.startswith('python'):
                status = (entry / 'status').read_text()
                uid = next(line for line in status.splitlines() if line.startswith('Uid:')).split()[1:]
                assert uid == ['1000'] * 4, (name, uid)
                assert 'Umask:\t0077' in status, (name, 'private service umask')
                services[name] = int(entry.name)
    except (FileNotFoundError, ProcessLookupError):
        pass
assert len(services) == 3, services
# Installed nginx must still reach both private settings sockets after the UID change.
for route in ('/omnigent/', '/paseo/'):
    with urllib.request.urlopen('http://127.0.0.1:30142' + route, timeout=5) as reply:
        assert reply.status == 200

pid = services['/usr/local/lib/pi-paseo-ha/launch.mjs']
# Read private process state as its own UID; do not grant container SYS_PTRACE.
reader = subprocess.run(['/usr/local/bin/pi-agent-as-user', '/usr/bin/python3', '-I', '-c',
    "import json,pathlib,sys; print(json.dumps(dict(s.split('=',1) for s in pathlib.Path('/proc/'+sys.argv[1]+'/environ').read_bytes().decode().split('\\0') if '=' in s)))", str(pid)],
    text=True, capture_output=True, timeout=10)
assert reader.returncode == 0, reader.stderr
env = json.loads(reader.stdout)
assert env['HOME'] == '/data/pi-agent/home'
assert env['PI_CODING_AGENT_DIR'] == '/data/pi-agent'
assert env['npm_config_cache'].startswith(env['HOME'] + '/')
assert env['UV_CACHE_DIR'].startswith(env['HOME'] + '/')
for name, record in manifest.items():
    file = data / name
    if name == 'pi-paseo/daemon/paseo.pid':
        assert not file.exists()
        file, = file.parent.glob('.paseo.pid.root-migration-*')
    info = file.stat()
    if name in ('pi-paseo/state.json', 'omnigent-plugin/state.json'):
        saved = json.loads(file.read_text())
        assert saved['enabled'] is False, name
        if name.startswith('pi-paseo/'):
            assert saved['installationId'] == 'synthetic-only'
        assert (info.st_uid, info.st_gid, info.st_mode & 0o777) == (1000, 1000, 0o600)
        continue  # lifecycle may append operational metadata, never re-enable
    assert file.read_text() == record['payload'], name
    assert (info.st_uid, info.st_gid, info.st_mode & 0o777) == (1000, 1000, record['mode']), name
    assert info.st_ino == record['ino'] and info.st_mtime_ns == record['mtime'], name
assert not any((data / name).exists() for name in ['pi-paseo/daemon/paseo.pid', 'omnigent-plugin/boot.json'])
# The installed common launcher is also used by the real s6 service above.
child = subprocess.run(['/usr/local/bin/pi-agent-as-user', 'node', '/ha-nonroot/child.mjs'], env=env,
                       capture_output=True, text=True, timeout=60)
assert child.returncode == 0, child.stderr
child_receipt = json.loads(child.stdout.splitlines()[-1])

# A completely empty HOME and scrubbed environment must stay unauthenticated.
# The synthetic preserved files above are never treated as a working account.
noauth = Path('/tmp/ha-noauth')
noauth.mkdir(mode=0o700, exist_ok=True)
os.chown(noauth, 1000, 1000)
clean = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(noauth), 'CLAUDE_CONFIG_DIR': str(noauth / '.claude'),
         'DISABLE_TELEMETRY': '1', 'DISABLE_AUTOUPDATER': '1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}
cli = '/opt/pi-clis/claude/node_modules/.bin/claude'
launcher = ['/usr/local/bin/pi-agent-as-user']
auth = subprocess.run(launcher + [cli, 'auth', 'status', '--json'], env=clean, text=True, capture_output=True, timeout=30)
assert auth.returncode != 0, 'no-auth fixture cannot pass login'
auth_record = json.loads(auth.stdout)
assert auth_record['loggedIn'] is False, 'must report missing authentication'

# Match the official server's launch capability in default mode. Only an SDK
# initialize control request is sent, never a user/prompt message.
args = [cli, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--permission-mode', 'default', '--allow-dangerously-skip-permissions']
root_env = dict(clean, HOME='/tmp/ha-root-guard', CLAUDE_CONFIG_DIR='/tmp/ha-root-guard/.claude')
root = subprocess.run(args, env=root_env, input='', text=True, capture_output=True, timeout=30)
assert root.returncode != 0 and 'root' in root.stderr.lower() and 'permissions' in root.stderr.lower(), 'root guard must remain intact'
proc = subprocess.Popen(launcher + args, env=clean, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
try:
    request = {'type': 'control_request', 'request_id': 'offline-init', 'request': {'subtype': 'initialize', 'hooks': {}}}
    proc.stdin.write(json.dumps(request) + '\n')
    proc.stdin.flush()
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout, selectors.EVENT_READ)
    initialized = False
    until = time.monotonic() + 30
    while time.monotonic() < until:
        if not selector.select(1):
            if proc.poll() is not None:
                break
            continue
        line = proc.stdout.readline()
        if not line:
            break
        response = json.loads(line)
        if response.get('type') == 'control_response' and response.get('response', {}).get('request_id') == 'offline-init':
            assert response['response']['subtype'] == 'success', response
            initialized = True
            break
    assert initialized, 'official CLI must initialize as nonroot with no user message'
finally:
    proc.terminate()
    try:
        proc.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()

# Repeat migration after startup writers stop in the host script, not here.
print(json.dumps(dict(success=True, serviceUids={name: 1000 for name in services},
    preservedFiles=len(manifest), disabledPreserved=True, rootGuardRetained=True, supervisorFixture=True,
    officialCliInitialized=True, loggedIn=False, modelCalls=0, child=child_receipt)))
