import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The release channel of an extension version (docs/RELEASE.md, ADR 0034). The Marketplace
// has no semver pre-release suffixes, so VS Code's convention applies: an even minor is a
// release and an odd minor a pre-release (0.2.* releases, 0.3.* pre-releases).
//
//   node scripts/release-channel.mjs            # the version in apps/vscode/package.json
//   node scripts/release-channel.mjs 0.3.0      # an explicit version
//
// Prints `version=<version>` and `prerelease=<true|false>`, the lines the Release workflow
// appends to $GITHUB_OUTPUT.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isPreRelease(version) {
  const match = VERSION.exec(String(version));
  if (!match) throw new Error(`Not a MAJOR.MINOR.PATCH extension version: ${JSON.stringify(version)}`);
  return Number(match[2]) % 2 === 1;
}

export function extensionVersion(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  return JSON.parse(readFileSync(join(root, 'apps', 'vscode', 'package.json'), 'utf8')).version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const version = process.argv[2] ?? extensionVersion();
  const prerelease = isPreRelease(version);
  console.log(`version=${version}`);
  console.log(`prerelease=${String(prerelease)}`);
}
