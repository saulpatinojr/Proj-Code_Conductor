import { isBuiltin } from 'node:module';
import { createRequire } from 'node:module';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(pathToFileURL(resolve(root, 'package.json')));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const outfile = resolve(root, 'packages/cli/dist/r3-broker.mjs');
const entryPoint = resolve(root, 'packages/cli/src/r3-broker-entry.ts');
const result = await build({
  absWorkingDir: root,
  entryPoints: [entryPoint],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  legalComments: 'inline',
  metafile: true,
  write: false,
  tsconfigRaw: {
    compilerOptions: {
      baseUrl: '.',
      paths: {
        '@code-conductor/core/home': ['packages/core/src/home.ts'],
        '@code-conductor/policy/approvals': ['packages/policy/src/approvals.ts'],
        '@code-conductor/policy/protected-approval': ['packages/policy/src/protected-approval.ts'],
        '@code-conductor/runtime/next-actions': ['packages/runtime/src/next-actions.ts'],
      },
    },
  },
});
const outputs = Object.values(result.metafile.outputs);
if (result.outputFiles.length !== 1 || outputs.length !== 1 ||
    outputs[0].imports.some(({ path, external }) => !external || !isBuiltin(path))) {
  throw new Error('The R3 broker must be a single file with only Node builtin imports.');
}
for (const path of [resolve(root, 'packages'), resolve(root, 'packages/cli'), resolve(root, 'packages/cli/dist')]) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The broker output path contains a reparse point.');
}
const contents = result.outputFiles[0].contents;
let created = null;
try {
  // Exclusive create never follows or replaces an existing entry, including a link.
  created = await open(outfile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
if (created) {
  try {
    await created.writeFile(contents);
  } finally {
    await created.close();
  }
} else {
  // Reuse only an identical regular file; read and verify through one handle, never by path.
  const existing = await open(outfile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await existing.stat();
    const entry = await lstat(outfile);
    if (!opened.isFile() || entry.isSymbolicLink() || !entry.isFile() ||
        opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error('The existing broker output is not a plain file.');
    }
    if (Buffer.compare(await existing.readFile(), contents) !== 0) {
      throw new Error('The existing broker output differs; remove the generated file before rebuilding.');
    }
  } finally {
    await existing.close();
  }
}
