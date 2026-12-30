// Live proof, against the real Pi Web 0.26.1 server, in the layout the Woow
// containers ship (Podman here; PaaS k3s and the HA add-on use the same layout):
//   <prefix>/bin/pi-web                      the update-blocking wrapper (pi-web-wrapper.sh)
//   <prefix>/lib/node_modules/@agegr/pi-web  link to the built package
//   .next and every directory below it       not writable by the server's user (root owns them in the image)
//   .next/prerender-manifest.json            link into a private writable directory
//   .next/server/preview-props.json          link into the same directory
//   .next/cache                              link into the same directory
// prepare-preview.mjs (as pi-web-start.sh runs it) writes the private copies with fresh secrets.
// Checked: the server starts through the wrapper and bin/pi-web.js; the build-time preview id (public: it is in
// every published image), a random id AND the id currently in the files all get 401 behind the password gate,
// because Pi Web 0.26.1 starts Next through bin/next-server.js, which drops x-prerender-revalidate (#2381);
// positive control: the same build started directly with Next's CLI (no launcher) does honour the id in the files;
// /, /login, the Settings tabs (Omnigent, Agent Connect, AI 帳號) and the ChatGPT sign-in are served;
// `pi-web update` is refused.
//
// PI_WEB_ROOT is the built, patched package (.next and node_modules); it is not
// modified. Only status codes and booleans are reported, never a secret.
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
assert.ok(source, 'PI_WEB_ROOT must point to the built, patched Pi Web package');
assert.ok(fs.existsSync(path.join(source, '.next/BUILD_ID')), 'PI_WEB_ROOT must contain a production build');
const prepareHelper = process.env.PI_PREPARE_PREVIEW || '/usr/local/lib/pi-web/prepare-preview.mjs';
const wrapper = fileURLToPath(new URL('../pi-web-wrapper.sh', import.meta.url));
const secretKeys = ['previewModeId', 'previewModeSigningKey', 'previewModeEncryptionKey'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

function request(port, pathname, headers = {}, { body = false, until } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers }, (response) => {
      const chunks = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
      };
      response.on('data', (chunk) => {
        if (body || until) chunks.push(chunk);
        if (until && until(Buffer.concat(chunks).toString('utf8'))) { finish(); req.destroy(); }
      });
      response.once('end', finish);
      response.once('close', finish);
    });
    req.setTimeout(20000, () => req.destroy(new Error(`request ${pathname} timed out`)));
    req.once('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
  });
}
const status = async (port, pathname, headers) => (await request(port, pathname, headers)).status;

function makeLayout(pkgSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctr-layout-'));
  const prefix = path.join(root, 'usr-local'), pkg = path.join(root, 'piweb-source-package');
  const priv = path.join(root, 'tmp-pi-web-preview'), home = path.join(root, 'home');
  const next = path.join(pkg, '.next'), server = path.join(next, 'server');
  for (const dir of [pkg, home, path.join(prefix, 'bin'), path.join(prefix, 'lib/node_modules/@agegr')]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(priv, { mode: 0o700 });
  fs.cpSync(path.join(pkgSource, 'bin'), path.join(pkg, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(pkgSource, 'package.json'), path.join(pkg, 'package.json'));
  fs.symlinkSync(path.join(source, 'node_modules'), path.join(pkg, 'node_modules'));
  const cache = path.join(source, '.next/cache');
  fs.cpSync(path.join(source, '.next'), next, { recursive: true, filter: (from) => from !== cache });
  fs.symlinkSync(pkg, path.join(prefix, 'lib/node_modules/@agegr/pi-web'));
  fs.copyFileSync(wrapper, path.join(prefix, 'bin/pi-web'));
  fs.chmodSync(path.join(prefix, 'bin/pi-web'), 0o755);

  const links = [path.join(next, 'prerender-manifest.json'), path.join(server, 'preview-props.json')];
  // The image keeps the build-time copies as *.image.json; a plain build has only the files themselves.
  const images = links.map((link) => {
    const image = link.replace(/\.json$/, '.image.json');
    if (fs.existsSync(image)) return image;
    fs.copyFileSync(link, image);
    return image;
  });
  const published = { manifest: readJson(images[0]).preview, props: readJson(images[1]) };
  for (const link of links) { fs.rmSync(link); fs.symlinkSync(path.join(priv, path.basename(link)), link); }
  const prepared = spawnSync(process.execPath, [prepareHelper, images[0], priv, images[1]], { encoding: 'utf8' });
  assert.equal(prepared.status, 0, `prepare-preview failed: ${prepared.stderr}`);
  fs.mkdirSync(path.join(priv, 'next-cache'), { mode: 0o700 });
  fs.symlinkSync(path.join(priv, 'next-cache'), path.join(next, 'cache'));
  // Every directory of the build, deepest first: the server's user can read but not create, rename or delete.
  const dirs = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(dir, entry.name));
    dirs.push(dir);
  };
  walk(next);
  for (const dir of dirs) fs.chmodSync(dir, 0o555);
  const listing = () => dirs.map((dir) => `${dir}:${fs.readdirSync(dir).sort().join(',')}`).join('\n');
  const before = listing();
  const dispose = () => {
    for (const dir of [...dirs].reverse()) { try { fs.chmodSync(dir, 0o755); } catch { /* gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, prefix, pkg, priv, home, links, published, listing, before, dispose };
}

const pids = [];
async function launch(layout, port, { password } = {}) {
  const env = {
    ...process.env, HOME: layout.home, PI_CODING_AGENT_DIR: path.join(layout.home, 'agent'),
    NEXT_TELEMETRY_DISABLED: '1', PORT: String(port),
  };
  delete env.PI_WEB_PASSWORD;
  delete env.PI_WEB_SKIP_VERSION_CHECK; // the wrapper must set it
  if (password) env.PI_WEB_PASSWORD = password;
  const child = spawn(path.join(layout.prefix, 'bin/pi-web'), ['--port', String(port), '--hostname', '127.0.0.1', '--no-open'], {
    cwd: layout.home, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env,
  });
  pids.push(child.pid);
  console.log(`# server pgid ${child.pid} port ${port}`);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const stop = async () => {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      try { process.kill(-child.pid, signal); } catch { /* group gone */ }
      if (await Promise.race([exited.then(() => true), delay(8000).then(() => false)])) break;
    }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nothing left */ }
    console.log(`# server pgid ${child.pid} stopped`);
  };
  return { child, exited, stop, output: () => output };
}

async function waitReady(run, port, pathname, wanted) {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (run.child.exitCode !== null) throw new Error(`pi-web exited early (${run.child.exitCode}): ${run.output().slice(-600)}`);
    try { if ((await status(port, pathname)) === wanted) return; } catch { /* not listening yet */ }
    await delay(500);
  }
  throw new Error('pi-web did not start answering within 120 s');
}

test('the update-blocking wrapper refuses `pi-web update` and passes other commands through', () => {
  const layout = makeLayout(source);
  try {
    const bin = path.join(layout.prefix, 'bin/pi-web');
    const env = { ...process.env, HOME: layout.home, PI_CODING_AGENT_DIR: path.join(layout.home, 'agent') };
    for (const args of [['update'], ['update', '--check']]) {
      const refused = spawnSync(bin, args, { encoding: 'utf8', env });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /pi-web update is turned off in this container/);
    }
    const version = spawnSync(bin, ['version'], { encoding: 'utf8', env });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /0\.26\.1/);
  } finally { layout.dispose(); }
});

test('read-only .next, linked secrets: the launcher starts Next through next-server.js and no preview id skips the gate', { timeout: 300000 }, async () => {
  const layout = makeLayout(source);
  const published = new Set([layout.published.manifest.previewModeId, layout.published.props.previewModeId]);
  try {
    const port = await freePort();
    const run = await launch(layout, port, { password: crypto.randomBytes(12).toString('hex') });
    try {
      await waitReady(run, port, '/api/home', 401);
      const props = readJson(path.join(layout.priv, 'preview-props.json'));
      const manifest = readJson(path.join(layout.priv, 'prerender-manifest.json')).preview;
      for (const key of secretKeys) {
        assert.equal(props[key], manifest[key], `${key}: both files carry one set of secrets`);
        assert.notEqual(props[key], layout.published.props[key], `${key} was rotated by prepare-preview`);
      }
      for (const link of layout.links) assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the links are still links');
      for (const name of ['preview-props.json', 'prerender-manifest.json']) {
        assert.equal(fs.statSync(path.join(layout.priv, name)).mode & 0o777, 0o600, `${name} is owner-only`);
      }
      assert.equal(fs.readdirSync(layout.priv).some((name) => name.endsWith('.tmp')), false, 'no temp file left');
      assert.equal(layout.listing(), layout.before, 'nothing was created in or removed from .next');

      for (const stale of published) {
        assert.equal(await status(port, '/api/home', { 'x-prerender-revalidate': stale }), 401, 'the published build-time id must not skip the gate');
      }
      assert.equal(await status(port, '/api/home', { 'x-prerender-revalidate': crypto.randomBytes(16).toString('hex') }), 401);
      assert.equal(await status(port, '/api/home', { 'x-prerender-revalidate': props.previewModeId }), 401,
        'the id in the files does not skip the gate either: bin/next-server.js drops the header (#2381)');
      assert.equal(await status(port, '/login'), 200, 'the sign-in page is served');
      const home = await request(port, '/');
      assert.equal(home.status, 307);
      assert.match(String(home.headers.location), /\/login/);
      console.log('# password launch: started, published/random/current id all 401, /login 200, / 307 -> /login');
    } finally { await run.stop(); }

    // Positive control: the same build and the same id, Next started without the launcher, does skip the gate.
    // This is what proves the 401 above comes from the header drop and not from a request that never reached Next.
    const directPort = await freePort();
    const props = readJson(path.join(layout.priv, 'preview-props.json'));
    const env = { ...process.env, HOME: layout.home, PI_CODING_AGENT_DIR: path.join(layout.home, 'agent'), NEXT_TELEMETRY_DISABLED: '1',
      PI_WEB_PASSWORD: crypto.randomBytes(12).toString('hex'), PI_WEB_HOSTNAME: '127.0.0.1' };
    const child = spawn(process.execPath, [path.join(layout.pkg, 'node_modules/next/dist/bin/next'), 'start', '-p', String(directPort), '-H', '127.0.0.1'], {
      cwd: layout.pkg, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    pids.push(child.pid);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const direct = { child, exited, output: () => output, stop: async () => {
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        try { process.kill(-child.pid, signal); } catch { /* group gone */ }
        if (await Promise.race([exited.then(() => true), delay(8000).then(() => false)])) break;
      }
    } };
    try {
      await waitReady(direct, directPort, '/api/home', 401);
      assert.equal(await status(directPort, '/api/home', { 'x-prerender-revalidate': props.previewModeId }), 200,
        'positive control: Next started directly honours the id in the files');
      for (const stale of published) {
        assert.equal(await status(directPort, '/api/home', { 'x-prerender-revalidate': stale }), 401, 'even without the launcher the published id was rotated away');
      }
      console.log('# direct Next (no launcher): current id 200, published id 401');
    } finally { await direct.stop(); }
  } finally { layout.dispose(); }
});

test('container mode (no password): serves /, the Settings tabs and the ChatGPT sign-in', { timeout: 300000 }, async () => {
  const layout = makeLayout(source);
  try {
    const port = await freePort();
    const run = await launch(layout, port);
    try {
      await waitReady(run, port, '/', 200);
      const home = await request(port, '/', {}, { body: true });
      assert.match(home.body.toString('utf8'), /<html/i);
      assert.equal(await status(port, '/login'), 307, 'without a password /login goes back to /');

      // The client chunks that render Settings (the panel and the section list), as served by this server.
      const chunks = path.join(layout.pkg, '.next/static/chunks');
      const wanted = ['settings-section-tabs', '"omnigent"', '"paseo"', '"aiaccounts"', 'Agent Connect', '/omnigent?embedded=1',
        '/paseo/setup?embedded=1', '/ai-accounts?embedded=1', '__INGRESS_PATH__', 'no-referrer'];
      const files = fs.readdirSync(chunks, { recursive: true }).map(String).filter((file) => file.endsWith('.js'))
        .filter((file) => { const text = fs.readFileSync(path.join(chunks, file), 'utf8'); return wanted.some((item) => text.includes(item)); });
      assert.ok(files.length >= 1);
      let servedText = '';
      for (const file of files) {
        const served = await request(port, `/_next/static/chunks/${file.split(path.sep).join('/')}`, {}, { body: true });
        assert.equal(served.status, 200, `${file} is served`);
        assert.ok(served.body.equals(fs.readFileSync(path.join(chunks, file))), `${file} is served as built`);
        servedText += served.body.toString('utf8');
      }
      for (const text of wanted) assert.ok(servedText.includes(text), `the Settings chunks carry ${text}`);
      assert.ok(servedText.includes('AI 帳號') || servedText.includes('AI \\u5e33\\u865f'), 'the Settings chunks carry AI 帳號');
      assert.match(servedText, /"mcp","omnigent","paseo","aiaccounts"\]/, 'the three tabs follow MCP');

      // Sign in with ChatGPT: the stream reaches the authorization URL with this installation's device ID.
      const sse = await request(port, '/api/auth/login/openai', { accept: 'text/event-stream' },
        { until: (text) => /"type":"(auth|error)"/.test(text) });
      assert.equal(sse.status, 200);
      const event = sse.body.toString('utf8').split('\n').filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6))).find((item) => item.type === 'auth' || item.type === 'error');
      assert.equal(event?.type, 'auth', `ChatGPT sign-in did not reach authorization: ${event?.message ?? 'no event'}`);
      await delay(500);
      const deviceId = readJson(path.join(layout.home, 'agent/settings.json')).deviceId;
      assert.match(deviceId, /^[0-9a-f-]{36}$/);
      assert.equal(new URL(event.url).searchParams.get('ext_agent_host_id'), `urn:uuid:${deviceId}`);
      console.log('# container launch: / 200, /login 307, Settings chunk has the three tabs, ChatGPT sign-in carries the device ID');
    } finally { await run.stop(); }
  } finally { layout.dispose(); }
});
