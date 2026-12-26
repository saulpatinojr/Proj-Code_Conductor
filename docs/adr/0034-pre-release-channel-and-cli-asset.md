# ADR 0034 — A Marketplace pre-release channel and a standalone `ccon` release asset

- **Status:** Accepted (owner-delegated, 2026-12-26). The decision register entry D-093 stays VALIDATE until the first odd-minor tag runs the Release workflow end to end.
- **Date:** 2026-12-26
- **Scope:** how the Release workflow builds and publishes pre-releases, and whether and how the `ccon` CLI ships outside the VS Code extension (issue #267, from #14)
- **Related:** D-022 (human approval before external side effects), D-067 (release process), D-093; [`docs/RELEASE.md`](../RELEASE.md)

## Context

`docs/RELEASE.md` adopted VS Code's even/odd minor convention (`0.2.*` releases, `0.3.*`
pre-releases) but no pre-release could be built. The `ccon` runtime shipped only inside
the `.vsix` (`dist/ccon.js`), although #14 listed an optional CLI channel with the same
version policy. Publishing to a public registry is a release action that needs the
owner's approval.

## Decision

1. **Channel from the version.** The extension version's minor number selects the
   channel: odd is a Marketplace pre-release, even a release. The Release workflow's
   candidate job derives it once (`scripts/release-channel.mjs`) and passes it to the
   later jobs as a job output. It packages with `vsce package --pre-release`, the Draft
   job marks the GitHub release as a pre-release, and the Publish job runs
   `vsce publish --pre-release`. A pre-release goes through the same checks, SBOM,
   `SHA256SUMS`, attestation and verification, and the same `marketplace` environment
   approval, as a release. `scripts/package-vscode.mjs` refuses a `--pre-release` flag
   that disagrees with the version, and `vsce publish --pre-release` refuses a package
   that was not packaged as one.
2. **CLI as a GitHub release asset only.** Each release carries
   `code-conductor-ccon-<version>.tar.gz`, built in the candidate job from the extracted,
   smoke-tested `.vsix` (the same `dist/ccon.js`, packaged defaults and schema; no second
   build). It is smoke-tested outside the checkout, and the job fails unless
   `ccon version` prints the version in `apps/vscode/package.json`. It is listed in
   `SHA256SUMS`, attested in the Attest job, verified in the Draft job and attached to
   the draft release. It is not published to npm or any other registry; its
   `package.json` is `private`.

## Consequences

- Testers opt in with **Switch to Pre-Release Version** and leave with **Switch to
  Release Version**; there is no separate listing.
- Version numbers must keep increasing across both channels, because VS Code moves users
  to the highest version available.
- The CLI has no version of its own, so `ccon version` always names the extension
  release it came from.
- The Attest, Draft and Publish jobs keep their permissions and still run no repository
  code; they only read the candidate job's channel output.
- A registry package (for example npm) would need a new decision and owner approval.
