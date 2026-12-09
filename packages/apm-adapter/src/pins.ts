import { lte, valid } from 'semver';

/**
 * The one place Code Conductor names the APM release and Agent Packs commits it supports.
 *
 * D-077: Code Conductor and Agent Packs pin the same APM version. Agent Packs records its pin in
 * `tooling/apm-version.txt`; every check in this package, the CLI and the VS Code extension reads
 * the constant below instead of repeating the string, so one edit moves them all together.
 * `tests/apm-adapter/pins.test.ts` fails when these values disagree with `apm.yml`,
 * `apm.lock.yaml` or the CI workflows.
 */
export const SUPPORTED_APM_VERSION = '0.40.0';

/**
 * Lock formats whose fields this package reads. APM 0.33.0 wrote format 1; APM 0.40.0 writes
 * format 4, which adds `manifest_targets`, `package_targets` and `carried_licenses` and keeps
 * every field read here (`dependencies[].virtual_path`, `repo_url`, `resolved_commit`,
 * `deployed_files`, `deployed_file_hashes`, `deployments`, `local_deployed_*`).
 */
export const SUPPORTED_LOCKFILE_VERSIONS: readonly string[] = ['1', '4'];

/** Reviewed Agent Packs mirror commits, one per pack, matching this repository's `apm.yml`. */
export const REVIEWED_PACK_PINS = {
  'typescript-distinguished-engineer-pack': '97758f9436886ba4f6d0ea62f26f3d24ff102ea8',
  'github-expert-engineer-pack': '16f41836d65cbf79070ecdb2ef835c78c57b6ae6',
} as const;
export type ReviewedPack = keyof typeof REVIEWED_PACK_PINS;

/**
 * Whether a pack release can be installed with the supported APM. A release records the APM
 * version Agent Packs pinned when it was cut, so releases cut earlier carry an older pin; Agent
 * Packs revalidates every pack before it moves its pin, so those stay installable. A release cut
 * against an APM newer than the supported one was never validated here and is refused.
 */
export function releaseApmCompatible(recorded: string): boolean {
  const value = recorded.trim();
  return value.length <= 40 && /^\d+\.\d+\.\d+$/.test(value) && !!valid(value) && lte(value, SUPPORTED_APM_VERSION);
}

/** Whether `apm --version` output names exactly the supported release (for example "... version 0.40.0 (bd170df)"). */
export function reportsSupportedApm(stdout: string): boolean {
  return new RegExp(`(?:^|\\s)${SUPPORTED_APM_VERSION.replaceAll('.', '\\.')}(?:\\s|$)`).test(stdout.trim());
}
