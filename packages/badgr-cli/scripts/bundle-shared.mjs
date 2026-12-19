// Copies the internal workspace packages that ship inside the badgr-cli tarball into node_modules/ for `npm pack`
// and `npm publish` (prepack), and removes them again afterwards (postpack). Both are listed in bundledDependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesRoot = path.resolve(packageRoot, '..');

// badgr-shared ships its built output. badgr-local ships its source (no build step, no dependencies); its tests,
// examples and other repository-only files stay out of the tarball.
const bundles = [
  { name: 'badgr-shared', dir: 'shared', entries: ['dist', 'package.json'] },
  { name: 'badgr-local', dir: 'badgr-local', entries: ['bin', 'src', 'package.json', 'LICENSE', 'README.md'] },
];

const bundleRoot = (name) => path.join(packageRoot, 'node_modules', name);

if (process.argv[2] === 'prepare') {
  for (const { name, dir, entries } of bundles) {
    const source = path.join(packagesRoot, dir);
    fs.rmSync(bundleRoot(name), { recursive: true, force: true });
    fs.mkdirSync(bundleRoot(name), { recursive: true });
    for (const entry of entries) {
      fs.cpSync(path.join(source, entry), path.join(bundleRoot(name), entry), { recursive: true });
    }
  }
} else if (process.argv[2] === 'cleanup') {
  for (const { name } of bundles) fs.rmSync(bundleRoot(name), { recursive: true, force: true });
} else {
  throw new Error('expected prepare or cleanup');
}
