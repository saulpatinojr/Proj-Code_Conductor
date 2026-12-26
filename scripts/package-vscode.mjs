import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { extensionVersion, isPreRelease } from './release-channel.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = join(root, 'apps', 'vscode');
const releaseRoot = join(root, 'release');
const publisher = process.env.VSCE_PUBLISHER?.trim();

if (!publisher) throw new Error('VSCE_PUBLISHER is required. Configure the intended Marketplace publisher ID before packaging.');
if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(publisher)) throw new Error(`VSCE_PUBLISHER contains unsupported characters: ${publisher}`);

// `--pre-release` must agree with the version's channel (scripts/release-channel.mjs), so a
// release is never packaged as a pre-release or the other way round.
const unknown = process.argv.slice(2).filter((argument) => argument !== '--pre-release');
if (unknown.length > 0) throw new Error(`Unsupported argument(s): ${unknown.join(' ')}. The only option is --pre-release.`);
const preRelease = process.argv.includes('--pre-release');
const version = extensionVersion(root);
if (preRelease !== isPreRelease(version)) {
  throw new Error(preRelease
    ? `--pre-release was given, but ${version} has an even minor version, which is a release (docs/RELEASE.md).`
    : `${version} has an odd minor version, which is a pre-release: pass --pre-release (docs/RELEASE.md).`);
}

for (const file of ['dist/extension.js', 'dist/ccon.js', 'media/conductor.svg', 'media/icon.png']) {
  if (!existsSync(join(appRoot, file))) throw new Error(`Missing VS Code release input ${file}. Run npm run build first.`);
}

mkdirSync(releaseRoot, { recursive: true });
const stage = mkdtempSync(join(releaseRoot, '.vscode-stage-'));

try {
  cpSync(appRoot, stage, { recursive: true });
  for (const file of ['README.md', 'LICENSE', 'CHANGELOG.md']) cpSync(join(root, file), join(stage, file));

  const manifestPath = join(stage, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.publisher = publisher;
  manifest.license = 'Apache-2.0';
  manifest.repository = { type: 'git', url: 'https://github.com/saulpatinojr/Proj-Code_Conductor.git' };
  manifest.homepage = 'https://github.com/saulpatinojr/Proj-Code_Conductor#readme';
  manifest.bugs = { url: 'https://github.com/saulpatinojr/Proj-Code_Conductor/issues' };
  delete manifest.private;
  // The extension and ccon runtime are bundled, so Marketplace packages should
  // not carry the workspace node_modules graph. @types/vscode stays so vsce
  // still refuses API types newer than engines.vscode.
  delete manifest.dependencies;
  manifest.devDependencies = { '@types/vscode': manifest.devDependencies['@types/vscode'] };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const out = join(releaseRoot, `code-conductor-${manifest.version}.vsix`);
  // The locked vsce, run as a script under this Node: no npx and no batch shim, which Node
  // refuses to spawn without a shell on Windows (and this repository never uses one, D-061).
  const vsce = join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
  if (!existsSync(vsce)) throw new Error(`The locked @vscode/vsce is not installed at ${vsce}. Run npm ci first.`);
  const result = spawnSync(process.execPath, [vsce, 'package', '--no-dependencies', ...(preRelease ? ['--pre-release'] : []), '--out', out], {
    cwd: stage,
    stdio: 'inherit',
    shell: false,
  });
  if (result.status !== 0) throw new Error(`vsce package failed with exit code ${String(result.status)}`);
  if (!existsSync(out)) throw new Error(`vsce reported success but did not create ${out}`);
  console.log(out);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
