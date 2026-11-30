// Exercise the patched upstream code against the read-only .next layout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const source = process.env.PI_WEB_ROOT;
assert.ok(source, 'PI_WEB_ROOT must point to the patched upstream checkout');
const require = createRequire(import.meta.url);
const { rotatePreviewSecrets } = require(path.join(source, 'bin/rotate-preview-secrets.js'));
const keys = ['previewModeId', 'previewModeSigningKey', 'previewModeEncryptionKey'];
const original = { preview: Object.fromEntries(keys.map(k => [k, 'public-build-value'])), routes: { fixture: true } };

test('read-only .next rotates its private linked manifest atomically on each launch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-'));
  const next = path.join(root, '.next'), priv = path.join(root, 'private');
  try {
    fs.mkdirSync(next); fs.mkdirSync(priv, { mode: 0o700 });
    const target = path.join(priv, 'prerender-manifest.json');
    fs.writeFileSync(target, JSON.stringify(original), { mode: 0o600 });
    const link = path.join(next, 'prerender-manifest.json');
    fs.symlinkSync(target, link); fs.chmodSync(next, 0o555);
    let previous = original.preview;
    for (let i = 0; i < 2; i++) {
      const result = rotatePreviewSecrets(next);
      assert.equal(result.ok, true, result.reason);
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      const current = JSON.parse(fs.readFileSync(link));
      assert.deepEqual(current.routes, original.routes);
      for (const key of keys) assert.notEqual(current.preview[key], previous[key]);
      assert.deepEqual(fs.readdirSync(priv), ['prerender-manifest.json']);
      previous = current.preview;
    }
  } finally { fs.chmodSync(next, 0o700); fs.rmSync(root, { recursive: true, force: true }); }
});

test('CLI refuses to start Next if preview rotation fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-fail-'));
  try {
    fs.cpSync(path.join(source, 'bin'), path.join(root, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, '.next'));
    const fakeNext = path.join(root, 'node_modules/next/dist/bin/next.js');
    const marker = path.join(root, 'next-started');
    fs.mkdirSync(path.dirname(fakeNext), { recursive: true });
    fs.writeFileSync(fakeNext, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`);
    // A missing manifest is deterministic even when tests run as root.
    const result = spawnSync(process.execPath, [path.join(root, 'bin/pi-web.js')], {
      encoding: 'utf8', timeout: 10000, env: { ...process.env, PI_WEB_NO_OPEN: '1' },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /could not rotate pi-web's preview-mode secrets/);
    assert.equal(fs.existsSync(marker), false, 'Next must never be spawned on rotation failure');
    assert.doesNotMatch(result.stdout + result.stderr, /Ready in|Starting\.\.\./);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
