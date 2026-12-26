# Releases

Implements #14 and #267. Decisions: D-067, D-093 ([ADR 0034](adr/0034-pre-release-channel-and-cli-asset.md)).
A release is one VS Code extension package (`.vsix`, see [`INSTALL.md`](INSTALL.md)) and,
beside it, the same build's `ccon` runtime as a standalone CLI archive. It is built from a
version tag on `main`, tested, given a software bill of materials (SBOM) and a signed
build-provenance attestation, and left as a **draft** GitHub release for a person to
review and publish. An even minor version (`0.2.*`) is a release and an odd minor version
(`0.3.*`) a Marketplace **pre-release** ([Versions](#versions)). Nothing is published to
the Visual Studio Marketplace without a person's approval, and the CLI is published
nowhere but the GitHub release.

## Prerequisites (repository settings)

The checks below are only as strong as the repository's settings:

- **Tags.** A tag ruleset that limits who may create, move or delete tags. It should
  cover **all** tags, not only `v*`: a tag can carry another ref's name, for example
  `origin/main`.
- **Main.** A branch ruleset on `main` that requires pull requests.

Both are owner settings ([`REPOSITORY-GOVERNANCE.md`](REPOSITORY-GOVERNANCE.md), #3).
Until they are in place, anyone with write access can push to `main` or tag any commit
on it, and a release only shows that the commit was on `main`, not that it was reviewed.

## What the Release workflow does

`.github/workflows/release.yml` runs when a tag `vMAJOR.MINOR.PATCH` is pushed. It has
three jobs, each holding only the access it needs.

**Candidate.** This job runs the repository's code and dependencies, so it can neither
sign nor write:

1. It refuses the tag unless:
   - the tag equals the extension version (`v` + `apps/vscode/package.json` `version`);
   - the tagged commit is on `main` (`refs/remotes/origin/main`, by its full name, so
     that a tag cannot impersonate the branch);
   - the `VSCE_PUBLISHER` repository variable names the Marketplace publisher.

   It then derives the release channel from that version, once, with
   `scripts/release-channel.mjs` (odd minor: pre-release). The later jobs only read the
   result; none of them looks at the version again.
2. It sets up the pinned APM CLI and audits the committed package, lockfile, policy and
   projections. It then installs the locked npm dependencies (`npm ci --ignore-scripts`,
   no dependency cache) and runs the dependency audit, typecheck, tests and repository
   validation.
3. It packages the `.vsix`, with `vsce package --pre-release` for a pre-release
   (`scripts/package-vscode.mjs` refuses a flag that disagrees with the version), and runs
   the same installed-package smoke test as the release preflight on every pull request
   (see [`INSTALL.md`](INSTALL.md#validation)).
4. It builds the standalone CLI archive from that installed package, not from a second
   build ([Standalone `ccon` CLI](#standalone-ccon-cli)), extracts it outside the
   checkout and runs it against an unrelated folder. The job fails unless
   `node <asset>/dist/ccon.js version` prints the version in `apps/vscode/package.json`.
5. It writes:
   - the CycloneDX SBOM (`code-conductor-<version>.cdx.json`). This is npm's dependency
     graph of the two bundled workspaces, the extension and the `ccon` runtime, with
     development dependencies marked. The workflow fails if the SBOM does not list
     every package esbuild put in a bundle;
   - `SHA256SUMS` for the package, the CLI archive and the SBOM.

**Attest.** This job runs no repository code. It holds the signing permissions
(`id-token`, `attestations: write`). It creates a
[build-provenance attestation](https://docs.github.com/en/actions/security-guides/using-artifact-attestations-to-establish-provenance-for-builds)
for the package, the CLI archive and the SBOM with `actions/attest`, signed with a
short-lived Sigstore certificate tied to this workflow run.

**Draft.** This job also runs no repository or dependency code: only the pinned
artifact download, the runner's `gh` and `sha256sum`. Its `contents: write` permission
could do more than create a release, which is why it runs nothing else. It:

1. confirms the tag still points at the commit that was built, because a draft attaches
   to wherever the tag points when it is published;
2. checks that the candidate holds exactly the package, the CLI archive and the SBOM,
   and verifies each file's attestation against this workflow, this tag and this commit
   (below);
3. creates a draft release holding the package, the CLI archive, the SBOM, `SHA256SUMS`
   and verification notes. For an odd minor version the draft is marked as a GitHub
   **pre-release**.

The candidate files are also kept as a workflow artifact for 7 days. A file that carries
an attestation has not been approved: install only what a person published as a
release.

## Cutting a release

1. **Prepare the release in a pull request:**
   - choose the version by channel: an **even** minor for a release (`0.2.2`, `0.4.0`),
     an **odd** minor for a pre-release (`0.3.0`, `0.3.1`). A pre-release must be higher
     than the latest release, and the next release higher than the latest pre-release,
     because VS Code moves users to the highest version in their channel;
   - set `version` in `apps/vscode/package.json`, `packages/cli/package.json` and the `VERSION` constant in `packages/cli/src/index.ts` (the bundle smoke checks that `ccon version` equals the package version);
   - move the `CHANGELOG.md` entries from **Unreleased** to a section for that version,
     marked "(pre-release)" for an odd minor.
2. Merge it after review and CI.
3. Tag the merged commit on `main` and push the tag:

   ```sh
   git fetch origin main
   # The full ref name: a tag named origin/main would otherwise take precedence.
   git tag -a v0.2.0 -m "Architect Code Conductor 0.2.0" "$(git rev-parse refs/remotes/origin/main)"
   git push origin v0.2.0
   ```

4. **Review the draft release:**
   - check the workflow run and its attestation;
   - check the draft is marked **pre-release** exactly when the minor version is odd;
   - download the package and the CLI archive and verify them as below;
   - install it on a clean machine ([`WORKSTATION-VALIDATION.md`](WORKSTATION-VALIDATION.md)).

   Then, just before you publish, confirm the tag still names the commit in the release
   notes. The release attaches to wherever the tag points at that moment:

   ```sh
   git ls-remote origin 'refs/tags/v0.2.0^{}'
   ```

   Publish the draft only if that prints the commit the notes name.

A wrong tag fails before anything is built. Delete it (`git push origin :refs/tags/v0.2.0`)
and tag again.

## Versions

Extension versions are `MAJOR.MINOR.PATCH`. The Marketplace does not support semver
pre-release suffixes, and VS Code updates users to the highest version available. The
VS Code publishing guide therefore recommends an even minor number for releases and an
odd one for pre-releases (for example `0.2.*` and `0.3.*`). Architect Code Conductor follows that
convention: the Release workflow packages and publishes an odd minor version with
`--pre-release` and marks its GitHub release as a pre-release
([publishing extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension),
"Pre-release extensions"; checked 2026-12-26). `vsce publish --pre-release` also refuses a
package that was not packaged as a pre-release.

## Pre-release channel (testers)

Pre-releases go to the same Marketplace listing as releases. A tester opts in per
machine, in VS Code:

1. Open the Extensions view and select Architect Code Conductor.
2. Choose **Switch to Pre-Release Version**. VS Code installs the newest pre-release and
   keeps that installation on the pre-release channel; it still updates to a higher
   release if one appears.
3. To leave, choose **Switch to Release Version** on the same page. VS Code installs the
   newest release.

From the command line, `code --install-extension <publisher>.code-conductor-vscode --pre-release`
installs the pre-release. A pre-release `.vsix` from a GitHub release is installed and
verified like any other package. Local evidence and settings are not version-specific
([`INSTALL.md`](INSTALL.md#update)), so switching in either direction needs no migration.

## Standalone `ccon` CLI

Each GitHub release also carries `code-conductor-ccon-<version>.tar.gz`: the `ccon`
runtime from that release's `.vsix`, for use without VS Code. It is a release asset only;
it is not published to npm or any other registry. It holds one folder,
`code-conductor-ccon-<version>/`, with `dist/ccon.js`, the packaged defaults and schema it
reads from beside `dist/`, the license and a private `package.json` (ES module, the same
version). It needs Node.js 22 or newer and no `npm install`:

```sh
sha256sum -c SHA256SUMS
gh attestation verify code-conductor-ccon-<version>.tar.gz --repo saulpatinojr/Proj-Code_Conductor \
  --cert-identity https://github.com/saulpatinojr/Proj-Code_Conductor/.github/workflows/release.yml@refs/tags/v<version> \
  --source-ref refs/tags/v<version> --source-digest <commit> --deny-self-hosted-runners
tar -xzf code-conductor-ccon-<version>.tar.gz
node code-conductor-ccon-<version>/dist/ccon.js version   # prints <version>
```

Keep the folder together: the runtime finds its defaults and schema relative to
`dist/ccon.js`. Its version is always the extension's; there is no separate CLI version.

`engines.vscode` is the oldest VS Code the extension supports. `@types/vscode` is kept at
that same version, so the extension cannot compile against newer APIs. Packaging (vsce)
refuses newer types, and Dependabot does not raise them. Raise both together, on purpose.

## Verify a package

From the folder holding the downloaded release files:

```sh
sha256sum -c SHA256SUMS
gh attestation verify code-conductor-<version>.vsix --repo saulpatinojr/Proj-Code_Conductor \
  --cert-identity https://github.com/saulpatinojr/Proj-Code_Conductor/.github/workflows/release.yml@refs/tags/v<version> \
  --source-ref refs/tags/v<version> --source-digest <commit> --deny-self-hosted-runners
```

`<commit>` is the commit the release notes name. Check that it is on `main`.

**Installed from the Marketplace.** The Visual Studio Marketplace signs every extension
when it is published, and VS Code checks that signature when it installs an extension.
That check verifies the package's source and that it was not modified
([Extension runtime security](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security),
"Marketplace protections"; page dated 2026-12-09, checked 2026-12-13). The
`extensions.verifySignature` setting can turn the check off; VS Code's
[Extension Marketplace](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_the-extension-signature-cannot-be-verified-by-vs-code)
page advises caution before installing an extension whose signature cannot be verified.
That signature is the Marketplace's. The attestation checked above is this repository's
build provenance. For a `.vsix` downloaded from GitHub Releases and installed from a file,
use the checksums and attestation above; the VS Code pages do not describe a signature
check for that case.

With only `--repo`, `gh attestation verify` accepts a signature from any workflow on any
branch of the repository. The other flags pin it down to:

- the Release workflow, run for this tag (`--cert-identity`, which must match the signing
  certificate exactly);
- this release's tag and commit (`--source-ref`, `--source-digest`);
- a GitHub-hosted runner (`--deny-self-hosted-runners`).

`--cert-identity` is used instead of `--signer-workflow` because some `gh` versions match
the workflow by prefix only. See
[gh attestation verify](https://cli.github.com/manual/gh_attestation_verify). The
Draft job runs the same check before it creates the release. Artifact attestations are
available for public repositories on every current GitHub plan; a private repository
needs GitHub Enterprise Cloud.

## Roll back, deprecate, remove

- **Roll back:**
  - **A `.vsix` release:** install the previous version's package the same way
    (`code --install-extension code-conductor-<older>.vsix`).
  - **From the Marketplace (once published):** right-click the extension in the
    Extensions view, choose **Install Another Version**, then turn off its **Auto
    Update** item
    ([extension marketplace](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace)).
    An extension installed from a `.vsix` does not auto-update by default.

  Local evidence and settings are not version-specific ([`INSTALL.md`](INSTALL.md#update)).
  After any change of version, run the client smoke tests again only if a client
  changed too.
- **Deprecate:** the Marketplace deprecation flow is requested in the VS Code team's
  [deprecated extensions discussion](https://github.com/microsoft/vscode-discussions/discussions/1).
  VS Code never uninstalls or migrates a deprecated extension by itself. It offers a
  **Migrate** button only when the deprecation names an alternative extension or setting.
- **Unpublish, never remove:** unpublishing keeps statistics and the name. Removing an
  extension reserves its name permanently, even for its publisher.

## Publishing to the Marketplace (owner setup, then an approved job)

Publication needs decisions only the repository owner can make. The exact steps, with the
values fixed for this repository (publisher, Entra ID application, federated credential
subject, environment secrets, the `MARKETPLACE_PUBLISH` switch) are in
[`MARKETPLACE-PUBLISHING.md`](MARKETPLACE-PUBLISHING.md). In short:

1. create the publisher and set `VSCE_PUBLISHER` (`scripts/owner/Set-MarketplaceEnvironment.ps1`
   also creates the reviewed `marketplace` environment limited to `v*` tags);
2. register an Entra ID application with a federated credential for this repository's
   `marketplace` environment, and add it to the publisher as a Contributor;
3. store `AZURE_CLIENT_ID` and `AZURE_TENANT_ID` as **environment** secrets;
4. set the repository variable `MARKETPLACE_PUBLISH` to `true`, last.

The **Publish** job then runs after the Draft job on each release tag. It waits for your
approval in the `marketplace` environment, which is the human approval before this
external side effect. It checks the candidate again (checksums, the attestation against
this workflow, tag and commit, and that the tag still names the built commit), signs in
to Entra ID with `azure/login`, and publishes the verified `.vsix` with the repository's
locked `@vscode/vsce` (`vsce publish --azure-credential --packagePath`, via
`npx --no-install`, with `--pre-release` for an odd minor version). It runs no
repository script. The CLI archive is never published here. Approve it only after reviewing the
draft release as described above; declining leaves the draft and the attestation in
place and publishes nothing. There is no personal access token anywhere in this flow;
Azure DevOps retires global personal access tokens on December 1, 2026.

## Privacy

Architect Code Conductor sends no telemetry. Everything it records stays on your machine
([`INSTALL.md`](INSTALL.md#uninstall)). Its context-savings figures are local estimates,
not vendor billing or quota data. Provider clients and `gh` talk to their own services
under their own terms.
