// Live proof, against a real Next server, that the published preview id cannot skip proxy.ts.
//
// Next skips proxy.ts (the password gate and the Host/Origin/Fetch-Metadata checks) for a request whose
// x-prerender-revalidate header carries the preview mode id in server/preview-props.json. The build-time id
// is in every published image. Two layers stop it, the same as on Native and Podman:
//   1. Pi Web 0.26.1 (upstream #2381): bin/pi-web.js starts Next through bin/next-server.js, which drops
//      the header from every request;
//   2. the image keeps the build copies as *.image.json and links both live files into the private
//      /var/cache/pi-agent-preview, where rootfs/usr/local/lib/pi-web/prepare-preview.mjs (run by
//      pi-agent-runtime/start) writes one set of fresh secrets at every start.
// This test asks the running server:
//   A. through the add-on's launch path, on the image's layout (read-only .next, links into a private
//      directory, prepare-preview before each start), across two starts: the secrets are rotated at each
//      start (never the published ones, never the previous start's), and the published id, a random id
//      and the id of this start all meet the password gate (401);
//   B. positive control: the same copy with Next started directly (no launcher, nothing drops the header)
//      opens the gate for the id of this start (200), so the 401s above are the launcher's doing, and
//      still refuses the published id (401), so the rotation is a real second layer;
//   C. prepare-preview fails closed on a malformed build copy and on a directory that is not private.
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
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = process.env.PI_WEB_ROOT;
assert.ok(source, 'PI_WEB_ROOT must point to the built, patched upstream checkout');
assert.ok(fs.existsSync(path.join(source, '.next/BUILD_ID')), 'PI_WEB_ROOT must contain a production build');
const secretKeys = ['previewModeId', 'previewModeSigningKey', 'previewModeEncryptionKey'];
const prepareHelper = process.env.PI_PREPARE_PREVIEW
  || fileURLToPath(new URL('../rootfs/usr/local/lib/pi-web/prepare-preview.mjs', import.meta.url));
const prepare = (images, dir) => spawnSync(process.execPath, [prepareHelper, images[0], dir, images[1]], { encoding: 'utf8' });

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

// The image's layout (see the Dockerfile): .next is read-only; the build copies are *.image.json; the two
// live preview files and the Next cache are links into a private runtime directory.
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
  const links = [path.join(next, 'prerender-manifest.json'), path.join(server, 'preview-props.json')];
  const images = links.map(link => link.replace(/\.json$/, '.image.json'));
  links.forEach((link, index) => {
    assert.equal(fs.lstatSync(link).isFile(), true, `${path.relative(pkg, link)} is a regular file in the build`);
    fs.renameSync(link, images[index]);
    fs.symlinkSync(path.join(priv, path.basename(link)), link);
  });
  const published = { manifest: readJson(images[0]).preview, props: readJson(images[1]) };
  const fingerprint = () => images.map(sha).join(',');
  fs.mkdirSync(path.join(priv, 'next-cache'), { mode: 0o700 });
  fs.symlinkSync(path.join(priv, 'next-cache'), path.join(next, 'cache'));
  for (const file of images) fs.chmodSync(file, 0o444);
  fs.chmodSync(server, 0o555); fs.chmodSync(next, 0o555);
  const current = () => ({ manifest: readJson(path.join(priv, 'prerender-manifest.json')).preview, props: readJson(path.join(priv, 'preview-props.json')) });
  const dispose = () => {
    for (const dir of [next, server, priv]) { try { fs.chmodSync(dir, 0o700); } catch { /* already gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, pkg, priv, home, links, images, published, fingerprint, current, dispose };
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

test('the launcher drops x-prerender-revalidate and prepare-preview rotates the secrets at every start: no preview id skips the gate', { timeout: 300000 }, async () => {
  assert.ok(fs.existsSync(path.join(source, 'bin/next-server.js')), 'Pi Web >= 0.26.1 ships bin/next-server.js');
  assert.ok(!fs.existsSync(path.join(source, 'bin/rotate-preview-secrets.js')), 'the 0.25 rotation is gone upstream');
  const layout = imageLayout();
  const password = crypto.randomBytes(12).toString('hex');
  const { published } = layout;
  for (const key of secretKeys) assert.equal(published.props[key], published.manifest[key], `${key}: one set of secrets in both build copies`);
  const publishedId = published.props.previewModeId;
  const before = layout.fingerprint();
  try {
    // A. The add-on's launch path, twice, each start preceded by prepare-preview as pi-agent-runtime/start does.
    let previous = null;
    for (const round of [1, 2]) {
      const prepared = prepare(layout.images, layout.priv);
      assert.equal(prepared.status, 0, `prepare-preview failed (start ${round}): ${prepared.stderr}`);
      const { manifest, props } = layout.current();
      for (const key of secretKeys) {
        assert.equal(props[key], manifest[key], `${key}: both private copies carry one set of secrets`);
        assert.notEqual(props[key], published.props[key], `${key} was rotated away from the published value (start ${round})`);
        if (previous) assert.notEqual(props[key], previous[key], `${key} was rotated again (start ${round})`);
      }
      previous = props;
      for (const link of layout.links) assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the live files are still links');
      for (const name of ['preview-props.json', 'prerender-manifest.json']) {
        assert.equal(fs.statSync(path.join(layout.priv, name)).mode & 0o777, 0o600, `${name} is owner-only`);
      }
      assert.equal(fs.readdirSync(layout.priv).some(name => name.endsWith('.tmp')), false, 'no temp file left');
      const port = await freePort();
      const run = await launch(layout, port, password);
      try {
        assert.equal(await status(port), 401, 'sanity: the password gate answers without the header');
        assert.equal(await status(port, { 'x-prerender-revalidate': publishedId }), 401,
          `the published build-time preview id still skips the password gate (start ${round})`);
        assert.equal(await status(port, { 'x-prerender-revalidate': crypto.randomBytes(16).toString('hex') }), 401);
        assert.equal(await status(port, { 'x-prerender-revalidate': props.previewModeId }), 401,
          `the id of this start skips the gate through the launcher (start ${round}); bin/next-server.js must drop the header`);
      } finally { await run.stop(); }
    }
    assert.equal(layout.fingerprint(), before, 'the root-owned build copies are never rewritten');
    // B. Positive control: Next without the launcher honours the id of this start, and only that one.
    const port = await freePort();
    const direct = await launch(layout, port, password, { direct: true });
    try {
      assert.equal(await status(port), 401, 'sanity: the direct Next has the same password gate');
      assert.equal(await status(port, { 'x-prerender-revalidate': previous.previewModeId }), 200,
        'without bin/next-server.js the id the files hold must open the gate; otherwise part A proves nothing');
      assert.equal(await status(port, { 'x-prerender-revalidate': publishedId }), 401,
        'even without the launcher the published id was rotated away (second layer)');
    } finally { await direct.stop(); }
  } finally { layout.dispose(); }
});

test('prepare-preview fails closed: malformed build copy, or a runtime directory that is not private', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-prepare-'));
  try {
    const good = { previewModeId: 'a'.repeat(32), previewModeSigningKey: 'b'.repeat(64), previewModeEncryptionKey: 'c'.repeat(64) };
    const manifest = path.join(root, 'prerender-manifest.image.json'), props = path.join(root, 'preview-props.image.json');
    const bad = path.join(root, 'bad.image.json');
    fs.writeFileSync(manifest, JSON.stringify({ version: 4, routes: {}, preview: good }));
    fs.writeFileSync(props, JSON.stringify(good));
    fs.writeFileSync(bad, JSON.stringify({ previewModeId: 'a'.repeat(32) }));
    const ok = path.join(root, 'ok');
    assert.equal(prepare([manifest, props], ok).status, 0, 'control: a well-formed pair is prepared');
    assert.equal(fs.statSync(ok).mode & 0o777, 0o700);
    const malformed = prepare([manifest, bad], path.join(root, 'malformed'));
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /refusing to start/);
    const missing = prepare([manifest, path.join(root, 'absent.json')], path.join(root, 'missing'));
    assert.equal(missing.status, 1, 'a named but missing preview-props copy refuses to start');
    const open = path.join(root, 'open');
    fs.mkdirSync(open, { mode: 0o755 }); fs.chmodSync(open, 0o755);
    const shared = prepare([manifest, props], open);
    assert.equal(shared.status, 1, 'a runtime directory others can read refuses to start');
    assert.equal(fs.existsSync(path.join(open, 'preview-props.json')), false, 'nothing was written there');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
