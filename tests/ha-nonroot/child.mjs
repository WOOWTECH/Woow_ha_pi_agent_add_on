// Actual installed CLI and node-pty seam. No prompt, login, model or remote MCP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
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
console.log(JSON.stringify({ uid: process.getuid(), terminalUid: 1000, nativeWriterUid: native.uid, omnigentUid: 1000, cachesWritable: true, modelCalls: 0 }));
