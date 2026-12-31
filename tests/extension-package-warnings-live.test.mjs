// A new chat must not open with the SDK's "Host-provided extension packages" warning.
//
// Pi SDK 1.11+ (core/resource-loader.js collectExtensionPackageWarnings) adds a warning to every new
// conversation for each extension package whose package.json lists a host-provided Pi package in
// "dependencies"; Pi Web shows it as a toast over the first reply (Agent Connect 0.1.29 did this on
// HAOS). tests/versions.test.mjs checks the vendored manifests against a copied list. This test asks
// the real SDK the image ships (PI_WEB_ROOT, Pi Web 0.26.1 = SDK 1.12.0): its DefaultResourceLoader,
// the code a new chat runs, loads each vendored extension package's own package.json as a package root
// and must report no such warning. A package that lists @earendil-works/pi-coding-agent in
// "dependencies" must get one (positive control). The packages' code is not run: each package root
// keeps its real dependency fields and points "pi.extensions" at a no-op extension.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const piWebRoot = process.env.PI_WEB_ROOT;
assert.ok(piWebRoot, 'PI_WEB_ROOT must point to the built Pi Web package (its node_modules has the SDK)');
const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const sdkRoot = path.join(piWebRoot, 'node_modules/@earendil-works/pi-coding-agent');
const sdkVersion = JSON.parse(fs.readFileSync(path.join(sdkRoot, 'package.json'), 'utf8')).version;
const pins = JSON.parse(fs.readFileSync(path.join(repo, 'patches/pi-web-source/build-pins.json'), 'utf8'));
const WARNING = /Host-provided extension packages must be declared in peerDependencies/;

function packageRoot(base, name, manifest) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'noop.mjs'), 'export default function () {}\n');
  const pick = ({ name: pkgName, version, dependencies, peerDependencies, optionalDependencies }) =>
    ({ name: pkgName, version, dependencies, peerDependencies, optionalDependencies });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pick(manifest), type: 'module', pi: { extensions: ['./noop.mjs'] } }, null, 2));
  return dir;
}

async function warningsFor(dir, work) {
  const { DefaultResourceLoader } = await import(pathToFileURL(path.join(sdkRoot, 'dist/index.js')).href);
  const agentDir = fs.mkdtempSync(path.join(work, 'agent-'));
  const cwd = fs.mkdtempSync(path.join(work, 'cwd-'));
  // As installed: a package listed in the agent's settings.json "packages" (a temporary -e path gets no
  // package root and is never checked, so it could not catch anything).
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [dir] }));
  const loader = new DefaultResourceLoader({ cwd, agentDir, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload();
  const result = loader.getExtensions();
  return (result.warnings ?? []).filter((item) => WARNING.test(String(item.warning ?? item.message ?? '')));
}

test('the image SDK reports no host-provided-package warning for any bundled extension package', { timeout: 120000 }, async () => {
  assert.equal(sdkVersion, pins.piSdkVersion, 'PI_WEB_ROOT carries the pinned Pi SDK');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-warnings-'));
  try {
    // Positive control: the real loader does warn for a package shaped like Agent Connect 0.1.29.
    const bad = packageRoot(work, 'control', { name: 'control-extension', version: '0.0.0',
      dependencies: { '@earendil-works/pi-coding-agent': '^1.0.0' } });
    assert.equal((await warningsFor(bad, work)).length, 1, `SDK ${sdkVersion} no longer warns for a host package in dependencies; re-check this test`);

    const versions = JSON.parse(fs.readFileSync(path.join(repo, 'cli-runtime/versions.json'), 'utf8'));
    const archives = new Set(fs.readdirSync(path.join(repo, 'candidate-packages')).filter((name) => name.endsWith('.tgz'))
      .map((name) => path.join('candidate-packages', name)));
    if (versions.agentConnect?.archive) archives.add(versions.agentConnect.archive);
    if (versions.omnigentPlugin?.archive) archives.add(versions.omnigentPlugin.archive);
    assert.ok(archives.size >= 3, `expected the bundled extension packages, found ${[...archives].join(', ')}`);
    for (const archive of archives) {
      const manifest = JSON.parse(execFileSync('tar', ['-xzOf', path.join(repo, archive), 'package/package.json']).toString('utf8'));
      const dir = packageRoot(work, path.basename(archive, '.tgz'), manifest);
      const found = await warningsFor(dir, work);
      assert.deepEqual(found.map((item) => String(item.warning ?? item.message)), [], `${archive} would show the warning in every new chat`);
      console.log(`# ${archive}: no host-provided-package warning (SDK ${sdkVersion})`);
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
