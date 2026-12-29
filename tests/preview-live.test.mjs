// Live proof, against a real Next server, that the published preview id cannot skip proxy.ts.
//
// Next skips proxy.ts (the password gate and the Host/Origin/Fetch-Metadata checks) for a request whose
// x-prerender-revalidate header carries the preview mode id of the build. That id is in every published
// image. Pi Web 0.26.1 (upstream #2381) no longer rotates it at start: bin/pi-web.js starts Next through
// bin/next-server.js, which drops the header from every request. This test asks the running server:
//   A. through the add-on's launch path (bin/pi-web.js), on the image's layout (read-only .next, the
//      build-time preview files where the build put them), the published id and a random id both meet
//      the password gate (401), across two launches, and the files are not rewritten;
//   B. positive control: the same copy with Next started directly (no launcher, nothing drops the header)
//      opens the gate for that same id (200), so the 401s above are the launcher's doing and not a test
//      that cannot see a bypass.
//
// PI_WEB_ROOT is the built, patched checkout (CI: /opt/piweb-source/package, after
// `npm prune --omit=dev`, as the image ships it). Nothing in it is modified: the test works on
// a private copy that has the image's layout. Only status codes are reported, never an id.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const source = process.env.PI_WEB_ROOT;
assert.ok(source, 'PI_WEB_ROOT must point to the built, patched upstream checkout');
assert.ok(fs.existsSync(path.join(source, '.next/BUILD_ID')), 'PI_WEB_ROOT must contain a production build');
const secretKeys = ['previewModeId', 'previewModeSigningKey', 'previewModeEncryptionKey'];

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

const status = (port, headers = {}) => new Promise((resolve, reject) => {
  const request = http.get({ host: '127.0.0.1', port, path: '/api/home', headers }, response => {
    response.resume();
    response.once('end', () => resolve(response.statusCode));
  });
  request.setTimeout(5000, () => request.destroy(new Error('request timed out')));
  request.once('error', reject);
});

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The image's layout: .next is read-only and keeps the build-time preview files; only the Next cache is a
// link into a private runtime directory (see the Dockerfile).
function imageLayout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-live-'));
  const pkg = path.join(root, 'pkg'), priv = path.join(root, 'private'), home = path.join(root, 'home');
  const next = path.join(pkg, '.next'), server = path.join(next, 'server');
  for (const dir of [pkg, home]) fs.mkdirSync(dir);
  fs.mkdirSync(priv, { mode: 0o700 });
  fs.cpSync(path.join(source, 'bin'), path.join(pkg, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(source, 'package.json'), path.join(pkg, 'package.json'));
  fs.symlinkSync(path.join(source, 'node_modules'), path.join(pkg, 'node_modules'));
  const cache = path.join(source, '.next/cache');
  fs.cpSync(path.join(source, '.next'), next, { recursive: true, filter: from => from !== cache });
  const files = [path.join(next, 'prerender-manifest.json'), path.join(server, 'preview-props.json')];
  for (const file of files) assert.equal(fs.lstatSync(file).isFile(), true, `${path.relative(pkg, file)} is a regular file`);
  const published = { manifest: readJson(files[0]).preview, props: readJson(files[1]) };
  const fingerprint = () => files.map(sha).join(',');
  fs.mkdirSync(path.join(priv, 'next-cache'), { mode: 0o700 });
  fs.symlinkSync(path.join(priv, 'next-cache'), path.join(next, 'cache'));
  for (const file of files) fs.chmodSync(file, 0o444);
  fs.chmodSync(server, 0o555); fs.chmodSync(next, 0o555);
  const dispose = () => {
    for (const dir of [next, server, priv]) { try { fs.chmodSync(dir, 0o700); } catch { /* already gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, pkg, priv, home, published, fingerprint, dispose };
}

// One server start. `direct` starts Next itself (no launcher, so nothing drops the header).
async function launch(layout, port, password, { direct = false } = {}) {
  const args = direct
    ? [path.join(layout.pkg, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1']
    : [path.join(layout.pkg, 'bin/pi-web.js'), '--port', String(port), '--hostname', '127.0.0.1', '--no-open'];
  const child = spawn(process.execPath, args, {
    cwd: direct ? layout.pkg : layout.home, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env, HOME: layout.home, PI_CODING_AGENT_DIR: path.join(layout.home, 'agent'),
      PI_WEB_PASSWORD: password, PI_WEB_SKIP_VERSION_CHECK: '1', NEXT_TELEMETRY_DISABLED: '1',
    },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const stop = async () => {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      try { process.kill(-child.pid, signal); } catch { /* group already gone */ }
      if (await Promise.race([exited.then(() => true), delay(8000).then(() => false)])) break;
    }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nothing left */ }
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 120 && !ready; attempt++) {
      assert.equal(child.exitCode, null, `${direct ? 'next start' : 'pi-web'} exited early: ${stderr.slice(-400)}`);
      try { ready = (await status(port)) === 401; } catch { /* not listening yet */ }
      if (!ready) await delay(500);
    }
    assert.ok(ready, `${direct ? 'next start' : 'pi-web'} did not start answering within 60 s`);
  } catch (error) { await stop(); throw error; }
  return { stop };
}

test('the launcher drops x-prerender-revalidate: no preview id skips the password gate, and Next alone would honour it', { timeout: 300000 }, async () => {
  assert.ok(fs.existsSync(path.join(source, 'bin/next-server.js')), 'Pi Web >= 0.26.1 ships bin/next-server.js');
  assert.ok(!fs.existsSync(path.join(source, 'bin/rotate-preview-secrets.js')), 'the 0.25 rotation is gone upstream');
  const layout = imageLayout();
  const password = crypto.randomBytes(12).toString('hex');
  const { published } = layout;
  for (const key of secretKeys) assert.equal(published.props[key], published.manifest[key], `${key}: one set of secrets in both files`);
  const publishedId = published.props.previewModeId;
  const before = layout.fingerprint();
  try {
    // A. The add-on's launch path, twice.
    for (const round of [1, 2]) {
      const port = await freePort();
      const run = await launch(layout, port, password);
      try {
        assert.equal(await status(port), 401, 'sanity: the password gate answers without the header');
        assert.equal(await status(port, { 'x-prerender-revalidate': publishedId }), 401,
          `the published build-time preview id still skips the password gate (launch ${round})`);
        assert.equal(await status(port, { 'x-prerender-revalidate': crypto.randomBytes(16).toString('hex') }), 401);
        assert.equal(layout.fingerprint(), before, `the preview files were rewritten (launch ${round}); 0.26.1 rotates nothing`);
      } finally { await run.stop(); }
    }
    // B. Positive control: Next without the launcher honours that same id.
    const port = await freePort();
    const direct = await launch(layout, port, password, { direct: true });
    try {
      assert.equal(await status(port), 401, 'sanity: the direct Next has the same password gate');
      assert.equal(await status(port, { 'x-prerender-revalidate': publishedId }), 200,
        'without bin/next-server.js the id the files hold must open the gate; otherwise part A proves nothing');
    } finally { await direct.stop(); }
  } finally { layout.dispose(); }
});
