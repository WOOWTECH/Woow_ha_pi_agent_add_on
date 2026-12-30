import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// usage: prepare-preview.mjs <image prerender-manifest.json> <private runtime dir> [<image server/preview-props.json>]
// Next >= 16.4 reads its preview secrets from server/preview-props.json, so the image passes that copy too; if it is
// named but unreadable the launcher refuses to start rather than run with the build-time (public) preview ID.
//
// Pi Web 0.26.1 (#2381) no longer rotates the preview secrets itself: bin/pi-web.js starts Next through
// bin/next-server.js, which drops the x-prerender-revalidate header, so the public build-time ID no longer skips
// proxy.ts. This helper still gives both private copies one set of fresh secrets at every start (the rotation
// upstream 0.25.0 did in bin/rotate-preview-secrets.js), as a second layer for a Next started without the launcher.
// Never print a secret.
const KEYS = ['previewModeId', 'previewModeSigningKey', 'previewModeEncryptionKey'];
const hasSecrets = value => KEYS.every(key => typeof value?.[key] === 'string' && value[key].length > 0);
const fresh = () => ({
  // Lengths mirror what Next generates at build time.
  previewModeId: randomBytes(16).toString('hex'),
  previewModeSigningKey: randomBytes(32).toString('hex'),
  previewModeEncryptionKey: randomBytes(32).toString('hex'),
});

const [image, dir, propsImage] = process.argv.slice(2);
try {
  try { fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
    throw new Error('preview runtime directory must be private and owned by the runtime UID');
  }
  // The sources remain immutable image artifacts; only the private copies are
  // writable. Rename avoids following a pre-existing manifest symlink.
  const manifest = JSON.parse(fs.readFileSync(image, 'utf8'));
  if (!hasSecrets(manifest?.preview)) throw new Error('unexpected prerender manifest shape');
  const props = propsImage ? JSON.parse(fs.readFileSync(propsImage, 'utf8')) : null;
  if (propsImage && !hasSecrets(props)) throw new Error('unexpected preview-props shape');
  const secrets = fresh();
  // preview-props.json first: it is the copy Next compares against.
  const copies = [
    ...(props ? [[{ ...props, ...secrets }, 'preview-props.json']] : []),
    [{ ...manifest, preview: { ...manifest.preview, ...secrets } }, 'prerender-manifest.json'],
  ];
  for (const [value, name] of copies) {
    const tmp = path.join(dir, `${name}.${randomBytes(16).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, path.join(dir, name));
    } finally { fs.rmSync(tmp, { force: true }); }
  }
} catch {
  console.error('Cannot prepare private pi-web preview manifest; refusing to start.');
  process.exit(1);
}
