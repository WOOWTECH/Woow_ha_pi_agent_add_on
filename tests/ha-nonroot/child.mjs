// Actual installed CLI and node-pty seam. No prompt, login, model or remote MCP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
assert.equal(process.getuid(), 1000);
assert.equal(process.getgid(), 1000);
assert.deepEqual(process.getgroups().filter(g => g !== 1000), []);
const status = fs.readFileSync('/proc/self/status', 'utf8');
assert.match(status, /CapEff:\s+0000000000000000/);
assert.match(status, /NoNewPrivs:\s+1/);
for (const key of ['npm_config_cache', 'UV_CACHE_DIR']) {
  const file = path.join(process.env[key], 'ci-write'); fs.writeFileSync(file, 'fixture'); fs.unlinkSync(file);
}
const require = createRequire('/usr/local/lib/node_modules/@agegr/pi-web/package.json');
const pty = require('node-pty');
const terminal = pty.spawn('/bin/bash', ['-lc', 'id -u; printf "HOME=%s\\n" "$HOME"'], { env: process.env, cwd: process.env.HOME });
let output = '';
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => { terminal.kill(); reject(new Error('pty timeout')); }, 10000);
  terminal.onData(chunk => { output += chunk; });
  terminal.onExit(({ exitCode }) => { clearTimeout(timer); exitCode === 0 ? resolve() : reject(new Error('pty exit')); });
});
assert.match(output, /(?:^|\n)1000\r?\n/);
assert.ok(output.includes('HOME=/data/pi-agent/home'));
// This is a native PID writer test, not a daemon start or provider turn.
const { verifyNativeRuntime } = await import('/ha-nonroot/paseo-native-runtime.mjs');
const native = await verifyNativeRuntime({ bundle: '/opt/woow/pi-paseo-plugin', runtimeDir: '/opt/woow/paseo-runtime' });
assert.equal(native.uid, 1000);
// Native worker Python is directly readable/executable without a root install.
const python = spawnSync('/opt/omnigent/venv/bin/python', ['-I', '-B', '-c', 'import os,omnigent; assert os.getuid()==1000'], { encoding: 'utf8', timeout: 10000 });
assert.equal(python.status, 0, python.stderr);
// Drive the installed official provider spawn implementation, not a test shim.
const { runtimeDirectory } = await import('/opt/woow/pi-paseo-plugin/src/runtime-layout.mjs');
const runtime = runtimeDirectory({ runtimeDir: '/opt/woow/paseo-runtime' });
const provider = path.join(runtime, 'node_modules/@getpaseo/server/dist/server/server/agent/providers/claude');
assert.equal(createHash('sha256').update(fs.readFileSync(path.join(provider, 'agent.js'))).digest('hex'),
  '6f56bf2aee54221707b40ea35bcc201525190d6e88a20c0414f465c1ba088569', 'official 0.18.1 Claude provider bytes unchanged');
const { claudeQuery } = await import(pathToFileURL(path.join(provider, 'query.js')).href);
const empty = fs.mkdtempSync('/tmp/ha-official-provider-');
const controller = new AbortController();
let providerUid;
let releasePrompt;
const parked = new Promise(resolve => { releasePrompt = resolve; });
async function* noPrompt() { await parked; } // never yields an SDK user message
const query = claudeQuery({ prompt: noPrompt(), options: {
  cwd: empty, abortController: controller, permissionMode: 'default',
  allowDangerouslySkipPermissions: true, persistSession: false, settingSources: [],
  pathToClaudeCodeExecutable: '/opt/pi-clis/claude/node_modules/.bin/claude',
  env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: empty, CLAUDE_CONFIG_DIR: path.join(empty, '.claude'),
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
} }, { onChildProcess(child) {
  const childStatus = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8');
  assert.match(childStatus, /Uid:\s+1000\s+1000\s+1000\s+1000/);
  providerUid = 1000;
} });
let timer;
try {
  const initialized = await Promise.race([query.initializationResult(),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('official provider init timeout')), 30000); })]);
  assert.ok(initialized && typeof initialized === 'object');
  assert.equal(providerUid, 1000);
} finally {
  clearTimeout(timer); controller.abort(); releasePrompt(); query.close();
}
console.log(JSON.stringify({ uid: process.getuid(), terminalUid: 1000, nativeWriterUid: native.uid,
  omnigentUid: 1000, providerUid, officialProviderInitialized: true, publicRuntimeReady: true, cachesWritable: true, modelCalls: 0 }));
