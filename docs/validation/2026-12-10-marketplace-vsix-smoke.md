# Installed Marketplace VSIX smoke — Linux, 2026-12-10

## Scope

- **Host:** VS Code **1.150.0**, commit `c1c08d4bc39acf595a956a93846b9cd257d466af`, Linux x64, the official stable archive from Microsoft's update service. It ran headless under Xvfb.
- **Profile:** a clean profile, extensions folder and Code Conductor home, plus an unrelated empty workspace.
- **Runner:** the existing [`scripts/vscode-desktop-smoke.cjs`](../../scripts/vscode-desktop-smoke.cjs) with its 12 checks, launched as described in the [2026-10-28 procedure](2026-10-28-linux-vsix-smoke.md#repeat-against-an-installed-vsix).

This is extension-host command, document and task evidence. It is not a mouse or keyboard walkthrough, not Restricted Mode, and not a Windows run.

## Marketplace install

`code --install-extension hybridcloudworks.code-conductor-vscode` installed **0.2.0** from the Marketplace into the clean profile.

The installed bundles are byte-identical to the `.vsix` attached to the attested [v0.2.0 GitHub release](https://github.com/saulpatinojr/Proj-Code_Conductor/releases/tag/v0.2.0):

| File | SHA-256 |
|---|---|
| extension.js | `cbc492807f8d8aa3036948b1cb5f54ad3b3126d7e8fab021a410377691018781` |
| ccon.js | `f3ec9b08a9cedce33e0301705f2439df08bd0bfcee88363b50ca42c444f570cd` |

## Defect found: no live run updates on a clean machine

On a truly clean home, where `~/.code-conductor/runs` does not exist yet, the first nine checks passed. Check 9, "native capture watcher invalidates an altered open evidence document", then failed twice in a row with `Native evidence document did not revalidate`.

With the `runs` folder created before launch, all 12 checks passed. Cause:

- The extension created its run-store file watcher once, at activation, on a folder that did not exist yet.
- VS Code delivers no events for such a watcher.
- So on a new machine, run and evidence files written after activation did not update the views until VS Code was reloaded.

**Fix (#139):**
- The watcher is armed once the run store exists.
- Every view refresh checks again, and the end of a task triggers a refresh.
- Activation still creates nothing in the run store.
- A regression test in `tests/vscode/extension-events.test.ts` fails without the fix and passes with it.

**Re-test:** a VSIX built from the fix (test publisher `code-conductor-test`) passed all 12 checks on a clean home with no `runs` folder, at `2026-12-10T07:51:40Z`. Its `extension.js` SHA-256 is `eb9e089e5afa2e2ae4296df861777241d2389478d964af02feb5de05d017ecce`, and `ccon.js` is unchanged.

## Not covered

- Windows.
- A real mouse or keyboard click-through, or accessibility review.
- Restricted Mode on a real host.
- APM installation, Obsidian, paid providers, MCP activation and pull request actions.
