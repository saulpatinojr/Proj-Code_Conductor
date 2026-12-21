import { isBuiltin } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { build } from 'esbuild';

const outfile = 'packages/cli/dist/r3-broker.mjs';
const result = await build({
  entryPoints: ['packages/cli/src/r3-broker-entry.ts'],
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
await mkdir(dirname(outfile), { recursive: true });
await writeFile(outfile, result.outputFiles[0].contents);
