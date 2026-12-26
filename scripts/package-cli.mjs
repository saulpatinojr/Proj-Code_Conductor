import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Stages the standalone `ccon` release asset (docs/RELEASE.md, ADR 0034) from an extracted
// .vsix, so the CLI is the very runtime that was packaged and smoke-tested, not a second
// build. The bundle finds its defaults and schema beside `dist/` (`../defaults/`,
// `../schema/`), so the asset keeps that layout:
//
//   code-conductor-ccon-<version>/
//     package.json   (type: module, the extension version; private, never published)
//     LICENSE
//     dist/ccon.js
//     defaults/*.yaml, defaults/manifest.json
//     schema/contracts.schema.json
//
//   node scripts/package-cli.mjs --extension <extracted .vsix extension/ folder> --out <dir>
//
// Prints the staged folder. The Release workflow archives it; nothing here uploads it.
const option = (name) => {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Usage: node scripts/package-cli.mjs --extension <dir> --out <dir> (missing ${name})`);
  return resolve(value);
};
const extension = option('--extension');
const out = option('--out');

const isFile = (path) => existsSync(path) && lstatSync(path).isFile();
for (const file of ['package.json', 'dist/ccon.js', 'defaults/manifest.json', 'schema/contracts.schema.json']) {
  if (!isFile(join(extension, file))) throw new Error(`${extension} is not an extracted extension package: ${file} is missing.`);
}
const { version } = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`The package declares no MAJOR.MINOR.PATCH version: ${JSON.stringify(version)}`);
const licenses = readdirSync(extension).filter((name) => /^license(\.txt)?$/i.test(name) && isFile(join(extension, name)));
if (licenses.length !== 1) throw new Error(`Expected exactly one license file in ${extension}, found ${licenses.length}.`);

const stage = join(out, `code-conductor-ccon-${version}`);
if (existsSync(stage)) throw new Error(`${stage} already exists; stage into an empty folder.`);
mkdirSync(join(stage, 'dist'), { recursive: true });
cpSync(join(extension, 'dist', 'ccon.js'), join(stage, 'dist', 'ccon.js'));
// Only the defaults the packaged manifest names, so the smoke's digest check covers them all.
const listed = Object.keys(JSON.parse(readFileSync(join(extension, 'defaults', 'manifest.json'), 'utf8')).files ?? {});
mkdirSync(join(stage, 'defaults'));
for (const name of ['manifest.json', ...listed]) {
  if (name !== 'manifest.json' && !/^[a-z-]+\.yaml$/.test(name)) throw new Error(`Unexpected default name in defaults/manifest.json: ${name}`);
  cpSync(join(extension, 'defaults', name), join(stage, 'defaults', name));
}
mkdirSync(join(stage, 'schema'));
cpSync(join(extension, 'schema', 'contracts.schema.json'), join(stage, 'schema', 'contracts.schema.json'));
cpSync(join(extension, licenses[0]), join(stage, licenses[0]));
writeFileSync(join(stage, 'package.json'), `${JSON.stringify({
  name: 'code-conductor-ccon',
  version,
  description: 'Architect Code Conductor command-line runtime (ccon). Run: node dist/ccon.js <command>',
  private: true,
  type: 'module',
  license: 'Apache-2.0',
  engines: { node: '>=22' },
}, null, 2)}\n`);
console.log(stage);
