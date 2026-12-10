import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { REVIEWED_PACK_PINS, SUPPORTED_APM_VERSION, SUPPORTED_LOCKFILE_VERSIONS, readableLockFormat, releaseApmCompatible, reportsSupportedApm } from '../../packages/apm-adapter/src/pins.js';

const repository = join(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(join(repository, path), 'utf8');

// The pins are repeated in committed files that tooling, not this package, reads. These checks
// fail when one of them moves without the others: the drift that left Code Conductor on APM
// 0.33.0 after Agent Packs moved to 0.35.0 and then 0.40.0 (D-077).
describe('APM and Agent Packs pins agree across the repository', () => {
  it('pins exactly the reviewed pack commits in apm.yml', () => {
    const manifest = parse(read('apm.yml')) as { dependencies: { apm: string[] } };
    const declared = Object.fromEntries(manifest.dependencies.apm.map((reference) => {
      const match = /^hybridcloudworks\/Proj-AgentPacks\/([a-z0-9-]+-pack)#([a-f0-9]{40})$/.exec(reference);
      expect(match, `${reference} must name a reviewed pack by full commit`).not.toBeNull();
      return [match![1], match![2]];
    }));
    expect(declared).toEqual(REVIEWED_PACK_PINS);
  });

  it('commits a lock that the supported APM produced from those pins', () => {
    const lock = parse(read('apm.lock.yaml')) as { lockfile_version: string; apm_version: string; dependencies: { virtual_path: string; resolved_commit: string }[] };
    expect(lock.apm_version).toBe(SUPPORTED_APM_VERSION);
    expect(SUPPORTED_LOCKFILE_VERSIONS).toContain(lock.lockfile_version);
    expect(Object.fromEntries(lock.dependencies.map((entry) => [entry.virtual_path, entry.resolved_commit]))).toEqual(REVIEWED_PACK_PINS);
  });

  it('installs the supported APM in every CI workflow that installs APM', () => {
    const workflows = readdirSync(join(repository, '.github', 'workflows')).filter((name) => name.endsWith('.yml'));
    const pins = workflows.flatMap((name) => [...read(join('.github', 'workflows', name)).matchAll(/apm-version:\s*'([^']+)'/g)].map((match) => ({ name, version: match[1] })));
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin, `${pin.name}`).toEqual({ name: pin.name, version: SUPPORTED_APM_VERSION });
  });
});

describe('APM version rules', () => {
  it('accepts releases cut on the supported or an older APM and refuses newer or malformed pins', () => {
    for (const recorded of [SUPPORTED_APM_VERSION, `${SUPPORTED_APM_VERSION}\n`, '0.35.0', '0.33.0']) expect(releaseApmCompatible(recorded), recorded).toBe(true);
    for (const recorded of ['0.41.0', '1.0.0', '', 'latest', '0.40', '0.40.0-rc.1', 'v0.40.0', '0.40.0 0.33.0', '9'.repeat(41)]) expect(releaseApmCompatible(recorded), recorded).toBe(false);
  });

  it('recognises only the exact supported version in `apm --version` output', () => {
    expect(reportsSupportedApm(`Agent Package Manager (APM) CLI version ${SUPPORTED_APM_VERSION} (bd170df)`)).toBe(true);
    expect(reportsSupportedApm(SUPPORTED_APM_VERSION)).toBe(true);
    for (const output of ['APM 0.33.0', 'version 0.40.01', 'version 10.40.0', 'version 0x40x0', '']) expect(reportsSupportedApm(output), output).toBe(false);
  });
  it('reads formats 1 and 4, and format 2 only in the empty form an in-place removal of the last package writes', () => {
    const empty = { lockfile_version: '2', apm_version: SUPPORTED_APM_VERSION, manifest_targets: ['codex'], dependencies: [], deployments: [] };
    for (const version of ['1', '4']) expect(readableLockFormat({ lockfile_version: version, dependencies: [{ virtual_path: 'x' }] })).toBe(true);
    expect(readableLockFormat(empty)).toBe(true);
    expect(readableLockFormat({ lockfile_version: '2', dependencies: [] })).toBe(true);
    for (const variant of [
      { ...empty, dependencies: [{ virtual_path: 'x' }] },
      { ...empty, dependencies: undefined },
      { ...empty, deployments: [{ kind: 'project-relative', value: '.codex/agents/x.toml' }] },
      { ...empty, local_deployed_files: ['.agents/skills/x/SKILL.md'] },
      { ...empty, local_deployed_file_hashes: { '.agents/skills/x/SKILL.md': 'sha256:' + '0'.repeat(64) } },
      { ...empty, replacements: [{ from: 'a', to: 'b' }] },
      { ...empty, lockfile_version: '3' },
    ]) expect(readableLockFormat(variant), JSON.stringify(variant)).toBe(false);
  });
});
