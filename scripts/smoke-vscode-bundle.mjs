import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

// Runs the bundled runtime the way an installed extension does: from an extension folder
// outside this repository, against an unrelated empty folder, with a fresh home and no
// node_modules, APM or repository scaffolding.
//
//   node scripts/smoke-vscode-bundle.mjs                      # layout rebuilt from apps/vscode build output
//   node scripts/smoke-vscode-bundle.mjs --extension <dir>    # an extracted .vsix (its extension/ folder)
//   node scripts/smoke-vscode-bundle.mjs --cli <dir> --expect-version <version>
//                                                             # the extracted standalone CLI release asset
//
// With --extension or --cli, the folder may hold only regular files matching that layout's
// release allowlist, and must hold every required one. (Packaging itself includes only the
// "files" listed in apps/vscode/package.json; scripts/package-cli.mjs copies the CLI subset.)
// With --cli, `ccon version` must print --expect-version, the version the release is cut for.
const LAYOUTS = {
  extension: {
    shipped: [
      /^package\.json$/, /^readme\.md$/i, /^changelog\.md$/i, /^license(\.txt)?$/i,
      /^dist\/(extension|ccon)\.js$/, /^defaults\/[a-z-]+\.yaml$/, /^defaults\/manifest\.json$/,
      /^schema\/contracts\.schema\.json$/, /^media\/[a-z-]+\.svg$/, /^media\/icon\.png$/,
    ],
    required: ['package.json', 'dist/extension.js', 'dist/ccon.js', 'defaults/manifest.json', 'schema/contracts.schema.json'],
  },
  cli: {
    shipped: [
      /^package\.json$/, /^license(\.txt)?$/i, /^dist\/ccon\.js$/, /^defaults\/[a-z-]+\.yaml$/,
      /^defaults\/manifest\.json$/, /^schema\/contracts\.schema\.json$/,
    ],
    required: ['package.json', 'dist/ccon.js', 'defaults/manifest.json', 'schema/contracts.schema.json'],
  },
};

// Directory entries are not followed: a symlink or other special file is reported as such,
// so it never passes as one of the allowed names.
function files(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(root, path);
    const name = relative(root, path).split(sep).join('/');
    return [entry.isFile() ? name : `${name} (not a regular file)`];
  });
}

const option = (name) => {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value.`);
  return value;
};
const layoutName = process.argv.includes('--cli') ? 'cli' : process.argv.includes('--extension') ? 'extension' : undefined;
if (process.argv.includes('--cli') && process.argv.includes('--extension')) throw new Error('Pass --extension or --cli, not both.');
const installed = layoutName ? resolve(option(`--${layoutName}`)) : undefined;
const expectedVersion = option('--expect-version');
if (layoutName === 'cli' && !expectedVersion) throw new Error('--cli needs --expect-version <version>, the version the release is cut for.');
const temporary = mkdtempSync(join(tmpdir(), 'cc-distribution-smoke-'));
try {
  let extension = join(temporary, 'extension');
  if (installed) {
    const layout = LAYOUTS[layoutName];
    const shipped = files(installed);
    const unexpected = shipped.filter((file) => !layout.shipped.some((pattern) => pattern.test(file)));
    assert.deepEqual(unexpected, [], `The package ships files no release should: ${unexpected.join(', ')}`);
    for (const file of layout.required) assert.ok(shipped.includes(file), `The package is missing ${file}`);
    // The defaults are exactly the files the packaged manifest names, no more and no fewer.
    const listed = JSON.parse(readFileSync(join(installed, 'defaults', 'manifest.json'), 'utf8')).files;
    const defaults = Object.keys(listed).map((name) => `defaults/${name}`).sort();
    assert.deepEqual(shipped.filter((file) => /^defaults\/.*\.yaml$/.test(file)).sort(), defaults, 'The packaged defaults differ from defaults/manifest.json');
    for (const [name, digest] of Object.entries(listed)) assert.equal(createHash('sha256').update(readFileSync(join(installed, 'defaults', name))).digest('hex'), digest, `defaults/${name} does not match its digest in defaults/manifest.json`);
    // A copy outside this repository, as VS Code installs it under its extensions folder.
    cpSync(installed, extension, { recursive: true });
  } else {
    mkdirSync(join(extension, 'dist'), { recursive: true });
    cpSync(resolve('apps/vscode/dist/ccon.js'), join(extension, 'dist', 'ccon.js'));
    cpSync(resolve('apps/vscode/defaults'), join(extension, 'defaults'), { recursive: true });
    cpSync(resolve('apps/vscode/schema'), join(extension, 'schema'), { recursive: true });
    writeFileSync(join(extension, 'package.json'), '{"type":"module"}\n');
  }
  const workspace = join(temporary, 'unrelated');
  mkdirSync(workspace);
  // A fresh home: nothing from this machine's Code Conductor, Git or Node configuration.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CODE_CONDUCTOR_|GIT_|NODE_OPTIONS$|NODE_PATH$|XDG_)/i.test(name)));
  Object.assign(env, { HOME: temporary, USERPROFILE: temporary, APPDATA: join(temporary, 'AppData', 'Roaming'), LOCALAPPDATA: join(temporary, 'AppData', 'Local'), CODE_CONDUCTOR_HOME: join(temporary, '.code-conductor') });
  const ccon = (...args) => execFileSync(process.execPath, [join(extension, 'dist', 'ccon.js'), ...args], { cwd: workspace, encoding: 'utf8', timeout: 15000, maxBuffer: 1048576, env });

  const result = JSON.parse(ccon('workspace-validate', workspace));
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'workspace');
  assert.equal(result.sources.length, 7);
  if (installed) {
    // The runtime reports the version the package declares, and read-only commands work without any run.
    const declared = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8')).version;
    const reported = ccon('version').trim();
    assert.equal(reported, declared, `ccon version printed ${reported}, but the package declares ${declared}`);
    if (expectedVersion) assert.equal(reported, expectedVersion, `ccon version printed ${reported}, but the release is for ${expectedVersion}`);
    assert.match(ccon('worktrees'), /No Architect Code Conductor agent worktrees recorded/);
  }
  assert.deepEqual(readdirSync(workspace), []);
  const label = { extension: 'Installed VSIX', cli: 'Standalone CLI asset' }[layoutName] ?? 'Standalone bundled';
  console.log(`${label} runtime/defaults: PASS (no source tree, node_modules, APM, or repository scaffolding).`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
