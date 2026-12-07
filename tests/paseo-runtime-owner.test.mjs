// The build-time check of who owns the Paseo runtime (patches/assert-paseo-runtime-owner.mjs). 0.15.31 shipped the
// whole runtime root-owned, so Agent Connect (UID 1000) failed its chmod at every start (EPERM) and never became
// ready. The check must accept exactly one layout: the runtime directory and each release directory owned by 1000,
// everything else root-owned and not writable. A fake file system stands in for the image (a test cannot chown).
import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../patches/assert-paseo-runtime-owner.mjs';

const R = '/opt/woow/paseo-runtime', REL = `${R}/releases/0.18.1-r1-aaaaaaaaaaaa`, P = '/opt/woow/pi-paseo-plugin';
function image(overrides = {}) {
  const e = (kind, uid = 0, mode = 0o755, gid = 0) => ({ kind, uid, gid, mode });
  const tree = {
    [R]: e('dir', 1000, 0o700, 1000), [`${R}/releases`]: e('dir'), [REL]: e('dir', 1000, 0o700, 1000),
    [`${REL}/.pi-paseo-runtime.json`]: e('file', 0, 0o644), [`${REL}/package.json`]: e('file', 0, 0o644), [`${REL}/node_modules`]: e('dir'),
    [`${REL}/node_modules/pkg`]: e('file', 0, 0o644), [P]: e('dir'), [`${P}/node_modules`]: e('link', 0, 0o777), [`${P}/src`]: e('dir'),
  };
  Object.assign(tree, overrides);
  const children = dir => Object.keys(tree).filter(p => p !== dir && p.startsWith(dir + '/') && !p.slice(dir.length + 1).includes('/')).map(p => p.slice(dir.length + 1));
  const stat = p => { const x = tree[p]; if (!x) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { uid: x.uid, gid: x.gid, mode: x.mode, isDirectory: () => x.kind === 'dir', isSymbolicLink: () => x.kind === 'link' }; };
  // UID 1000 may write what it owns, and what a group or other write bit allows.
  const access = p => { const x = tree[p]; if (x.uid === 1000 || x.mode & 0o002) return; throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  return { lstat: stat, readdir: dir => { if (!tree[dir] || tree[dir].kind !== 'dir') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return children(dir); }, access, rootOwnedTrees: [P], uid: 1000 };
}

test('the layout that lets Agent Connect chmod its runtime directories passes', () => {
  assert.deepEqual(check(R, image()), []);
});
test('0.15.31 layout (every directory root-owned) is refused: the chmod would fail with EPERM', () => {
  const problems = check(R, image({ [R]: { kind: 'dir', uid: 0, gid: 0, mode: 0o755 }, [REL]: { kind: 'dir', uid: 0, gid: 0, mode: 0o755 } }));
  assert.ok(problems.some(p => p.includes(`not owned by 1000: ${R}`)));
  assert.ok(problems.some(p => p.includes(`not owned by 1000: ${REL}`)));
});
test('a release that is missing is refused', () => {
  const tree = image(); const lstat = tree.lstat;
  assert.ok(check(R, { ...tree, readdir: dir => dir === `${R}/releases` ? [] : tree.readdir(dir), lstat }).some(p => p.includes('no release directory')));
});
test('nothing but those directories may be handed over: a file, releases/ itself or a sub-directory owned by 1000 is refused', () => {
  const mine = (kind, mode) => ({ kind, uid: 1000, gid: 1000, mode });
  for (const [path, entry] of [[`${REL}/package.json`, mine('file', 0o644)], [`${R}/releases`, mine('dir', 0o755)], [`${REL}/node_modules`, mine('dir', 0o755)], [`${P}/src`, mine('dir', 0o755)]]) {
    const problems = check(R, image({ [path]: entry }));
    assert.ok(problems.some(p => p.includes(path)), `${path} must be reported: ${problems}`);
  }
});
test('a world-writable or group-1000-writable code file is refused', () => {
  assert.ok(check(R, image({ [`${REL}/package.json`]: { kind: 'file', uid: 0, gid: 0, mode: 0o666 } })).some(p => p.includes('world-writable')));
  assert.ok(check(R, image({ [`${REL}/package.json`]: { kind: 'file', uid: 0, gid: 1000, mode: 0o664 } })).some(p => p.includes('runtime group')));
});
