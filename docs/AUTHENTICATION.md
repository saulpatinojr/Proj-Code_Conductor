# Authentication and Billing Boundaries

## Principle

Architect Code Conductor coordinates official clients; it does not impersonate them, steal session state, or centralize consumer OAuth tokens.

## Subscription-first policy

Separately billed model APIs are disabled by default. Prefer each user's existing subscription-backed official client when supported.

| Lane | Preferred auth | Preferred billing path | Conductor behavior |
|---|---|---|---|
| GitHub / Copilot | GitHub/VS Code official sign-in | GitHub Copilot subscription | Use GitHub-native PR/review/Actions capabilities; never store GitHub OAuth tokens in Conductor state. |
| Claude Code | Claude subscription sign-in | Claude Max | Use official Claude Code CLI. Detect conflicting API-key environment variables and warn before execution. |
| Codex | ChatGPT sign-in in Codex | ChatGPT Business | Use official Codex CLI/client. Do not assume ChatGPT subscription grants general OpenAI API billing. |
| Kiro CLI | Kiro official authentication | Kiro Pro | Use Kiro CLI as Spec Lead and supported headless worker lane. Validate exact installed CLI auth/headless behavior before unattended use. |
| Google / Antigravity | Google official sign-in/keyring | Google AI Pro | Use official Google execution lane. Do not reuse browser cookies or export consumer session credentials. |
| Perplexity Pro | Perplexity consumer sign-in | Perplexity Pro | Research by hand, or with the official `perplexity` CLI after `ccon research --setup`. |
| Perplexity MCP/API | Official API key | separately billed API | Disabled by default; enable only with your own key and an explicit `--allow-api` (below). |
| Azure MCP/CLI | Microsoft Entra/Azure Identity | cloud account/IAM | Use user/service identity and RBAC; cloud writes remain policy-gated. |
| AWS MCP/CLI | Official AWS identity/OAuth/IAM | cloud account/IAM | Use AWS permissions as source of authority; cloud writes remain policy-gated. |
| Google Cloud MCP/CLI | Google Cloud IAM | cloud account/IAM | Use IAM as authority; enable only project-required toolsets. |

**Using Perplexity's paid API for research** is an explicit, separately
billed step that you take in your own client. No repository policy key enables it:
`allow_separately_billed_api` stays `false`, and the policy validator refuses `true`.

1. Create a Perplexity API key in Perplexity's own console. Your Pro sign-in is never
   used for this paid lane.
2. List the server with `ccon mcp --profiles research-automated --allow-api`. The explicit
   `--allow-api` flag is the consent; without it, separately billed servers are left out.
3. Configure that server in your native client by following its `source` documentation,
   with your own key.

Until then, research assignments stay manual (`ccon handoff`, then `ccon import`). Results keep
their source URLs (`Evidence.uri`) and the billing channel they ran on.

### Perplexity research with your subscription (#323)

`ccon research` asks for one question. It never accepts the question as a command option, because
process lists and shell history would show it.

**By hand (the default).** `ccon research --execute` records the question, and `ccon handoff`
prints the text to paste into Perplexity yourself.

**Automatic, after setup.** Perplexity's official program can do the research in Perplexity's
cloud, on your Pro, Max or Enterprise plan. It uses your plan's Computer allowance or credits,
never an API key. To set it up:

1. Install the program from
   [Perplexity's instructions](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/install-and-update.md).
2. Sign in with `perplexity login --account-only`. This does not let Perplexity control your computer.
3. If `perplexity login --status` still says `authenticated`, run `perplexity logout --device-only`.
   Your account stays signed in.
4. Run `ccon research --setup` in a terminal. It checks the program for free, asks two questions,
   and then asks you to approve one small test question.

Setup lasts 30 days, or until the program or account changes. No sign-in, password or email
address is stored. You approve every question before it is sent. A question is sent at most once:
if something goes wrong, you are told to look at the Perplexity session, never to pay twice.
Credits shown right after a run can read 0 because Perplexity has not finished counting; its **Usage
and credits** page has the real figure. There is a time limit (20 minutes unless you choose another) but no spending limit for one
question, so keep auto-refill off in Perplexity if you do not want to be charged.

#### Services linked to your Perplexity account

You can link services such as Notion or GitHub to your Perplexity account. Perplexity calls them
connectors. A service that shows **Connected** can be used by Perplexity while it works for you.
One that is installed but shows **Connect** cannot.

| How you do research | When it matters |
|---|---|
| **You paste the question into Perplexity** | A little. Perplexity may use a connected service, but you are there to see it and stop it. |
| **Automatic research** | More. Nobody is watching while it runs. A harmful web page could try to trick Perplexity into reading or changing something in a connected service. |

**The choice is yours.** Keep services connected if you want Perplexity to use them in its answers. It is told not to change anything in them, but that is an instruction, not a lock.
Disconnect them if research should see only public web pages. Architect Code Conductor does not
check or change them. To see or change them, open **Plugins**, then **Installed**, in Perplexity.
Uninstalling a plugin does not disconnect its service; use **Disconnect** on the service's own page.

## Credential storage

Architect Code Conductor MAY store:

- non-secret provider/harness IDs
- authentication status (`authenticated`, `not_authenticated`, `unknown`)
- credential source category (`subscription`, `api`, `cloud_iam`)
- billing mode category
- last health-check timestamp

Architect Code Conductor MUST NOT store:

- OAuth access tokens
- refresh tokens
- API key values
- browser cookies/session tokens
- SSH private keys
- cloud secret keys
- plaintext passwords

## `ccon doctor` checks

`ccon doctor` should inspect the environment without revealing values:

```text
GitHub/Copilot       authenticated / unavailable / unknown
Claude Code          subscription / api-key-conflict / unavailable
Codex                subscription / api / unavailable
Kiro                 subscription / headless-ready / unavailable
Antigravity          authenticated / unavailable / unknown
Perplexity           manual-pro / cli-subscription / paid-api-enabled / disabled
Azure                authenticated / unavailable
AWS                  authenticated / unavailable
GCP                  authenticated / unavailable
```

## Client states before a provider starts

Implements I02 (#34). Decision: D-065. For Codex, Claude Code and Kiro, Architect Code Conductor
tells four states apart, and `ccon doctor` reports each one on its own line:

| State | Established by | Without it |
|---|---|---|
| Installed | The client is on `PATH` and reports `--version`. | The assignment waits for a manual handoff. |
| Signed in | The client's own documented status command (below). | The provider is not started. |
| Healthy | The client reports its version and a sign-in state Architect Code Conductor recognises. | `ccon doctor` warns. A state it does not recognise also blocks starting. |
| Trusted | `ccon harness-smoke <client> --mode read\|modify` passed **for the installed version**. | The provider is not started. |

Official status commands:

| Client | Command | Signed in when | Subscription when | Source |
|---|---|---|---|---|
| Claude Code | `claude auth status` | Exit 0 and `"loggedIn": true` | `authMethod` is `claude.ai` or `oauth_token`. `api_key`, `api_key_helper` and `third_party` are billed separately. | [CLI reference](https://code.claude.com/docs/en/cli-reference) |
| Codex | `codex login status` | Exit 0 and `Logged in using …` on stderr | `Logged in using ChatGPT`. An API key or Amazon Bedrock is billed separately. | [`codex-rs/cli/src/login.rs`](https://github.com/openai/codex/blob/main/codex-rs/cli/src/login.rs) |
| Kiro | `kiro-cli whoami` | Exit 0 and `Logged in with …` | Always: every Kiro sign-in draws on the subscription's credits. | [CLI commands](https://kiro.dev/docs/reference/cli-commands/), [authentication](https://kiro.dev/docs/getting-started/authentication/) |

How the checks work:

- **The probes are diagnostics.** They run with no prompt and no repository: in an empty
  private temporary directory, so a repository's own client configuration cannot change
  the answer. They use the provider environment, so a variable Architect Code Conductor removes
  does not count. They have a 15-second timeout and bounded output.
- **The run sees what the probe saw.** Claude Code starts with `--setting-sources user`,
  so a repository's `.claude/settings.json`, `.claude/settings.local.json` and
  `.mcp.json` are not read. Under `claude -p` they would otherwise apply without a trust
  prompt, including an `env` block, `apiKeyHelper` and hooks, which could switch a
  subscription run to the repository's own credential or endpoint after the check
  ([what runs before you trust a folder](https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder)).
  Only your user-level and managed settings, `CLAUDE.md`, skills and commands load. The
  repository's own `CLAUDE.md`, project skills and commands are not loaded under this
  flag either; the task prompt asks every run to read `AGENTS.md` and the repository's
  instructions itself
  ([Claude Code features in the Agent SDK](https://code.claude.com/docs/en/agent-sdk/claude-code-features)).
- **The probe and the run read the same configuration.** A relative `CLAUDE_CONFIG_DIR`,
  `CODEX_HOME`, `HOME` or `USERPROFILE` is made absolute against the directory Code
  Conductor was started in, and an empty one is removed: Claude Code reads an empty
  `CLAUDE_CONFIG_DIR` as the working directory, which for a run is the repository. A
  relative or empty `ANTHROPIC_CONFIG_DIR` or XDG base directory (`XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`) is removed, as Claude Code and the
  XDG specification ignore one.
- **No user configuration from the repository.** A provider is not started when its
  explicit configuration directory (`CLAUDE_CONFIG_DIR` or `ANTHROPIC_CONFIG_DIR` for
  Claude Code, `CODEX_HOME` for Codex) lies inside the repository being run, directly or
  through a symlink, and `ccon harness-smoke` refuses the same, since it runs the provider
  for real. The sign-in probe cannot see the hooks, `env` block or credential helper such
  "user" settings could carry. `HOME` is not checked: when a repository is your home
  folder (dotfiles), its `.claude/` is your own user configuration.
- **The same client file throughout.** The version probe, the sign-in probe and the
  launch all run the one file the command resolves to on an absolute `PATH` entry. A
  relative entry such as `node_modules/.bin`, an empty entry, or (on Windows) the working
  directory could otherwise point the launch at a program in the repository.
- **Only three things are kept:** the state, the billing class and the client's short
  name for the method. Email addresses, organisations and the masked key Codex prints
  are not.
- **A provider starts only when all of these hold:**
  - the smoke test passed for its installed version;
  - its client reports a sign-in;
  - for an assignment billed to the subscription (`subscription_first`), that sign-in
    is a subscription.

  Otherwise the assignment is blocked before any worktree is created or approval asked,
  and `ccon next` points to the official sign-in. `ccon harness-smoke` refuses in the same
  cases, because the smoke test runs the provider for real.
- **Anything not recognised never counts.** That includes a status line or `authMethod`
  that is not documented, a probe that fails or times out, and a version that cannot be
  read.
- **Trust is bound to the client version.** After an upgrade, run the smoke tests
  again. A smoke test on a new version also clears what an older version had passed. A
  client whose version cannot be read is never trusted. A smoke test is not recorded
  when the version changes while it runs.

Results are read the same way. A provider's result is read only from its client's final
message in the documented machine-readable output: Claude Code's `result` field
([headless](https://code.claude.com/docs/en/headless)), and Codex's last `agent_message`
event ([non-interactive mode](https://developers.openai.com/codex/non-interactive-mode)).
Tool and command output can never supply one, and output without that final message
has no result.

Limits:

- **Classification follows the vendors' documented values.** A new method shows as
  unrecognised and blocks until Architect Code Conductor learns it.
- **Codex methods that are not recognised as subscription billing:** access token,
  personal access token and workload identity.
- **Kiro's JSON output shape is not documented** (`whoami --format json` exists), so
  its plain output is read instead. Exit 1 is a general failure, so only one that says
  it is not logged in counts as signed out; any other is unrecognised.
- **Your own Codex configuration can still choose billing.** In `~/.codex/config.toml`,
  `model_provider`, a provider's `env_key` or an `auth` command make `codex exec` bill
  another provider, while `codex login status` reports the stored sign-in only.
  Repository configuration cannot set these keys
  ([config reference](https://developers.openai.com/codex/config-reference)). Leave them
  unset for subscription runs.
- **Repository-supplied Claude Code project settings and MCP servers do not apply to
  runs.** Put what a run needs in your user settings, or hand the assignment off and run
  it in the client yourself.

Potential billing-changing environment variables should trigger warnings, for example API-key variables for AI providers when repository policy is `subscription_first` and `allow_separately_billed_api: false`. Architect Code Conductor also removes these credentials, and the variables that select a separately billed provider or endpoint (such as `CLAUDE_CODE_USE_BEDROCK` or `ANTHROPIC_BASE_URL`), from the environment of the provider clients it starts. The full list, and what it cannot cover (credentials a client reads from its own configuration), is in [`WORKTREES.md`](WORKTREES.md#provider-environment).

The diagnostic MUST print variable names/status only, never secret values.

## API-spend authorization

A task requiring separately billed APIs must carry explicit policy authorization in its `TaskEnvelope`/run policy. The default is deny.

Conceptual form:

```yaml
billing:
  mode: subscription_first
  allow_separately_billed_api: false
  max_api_spend_usd: 0
```

If enabled later, the runtime should log which lane incurred API use and enforce a configured ceiling where technically possible.

## Human approval and cloud credentials

Having valid cloud credentials does not grant an agent permission to perform production changes. Architect Code Conductor authority policy is an additional gate above native IAM/RBAC.

For R4 or otherwise destructive/external production tasks:

1. validate native identity/permissions;
2. prepare plan/diff/evidence;
3. stop before side effect;
4. request explicit human approval;
5. execute only the approved action;
6. record the result in the run manifest.

### What R4 can do today (`ccon r4-run`)

`runProtectedR4Action` (`packages/runtime/src/protected-r4.ts`), exposed as `ccon r4-run`,
implements the steps above for one pre-declared action against one explicit target:

- **Declaration.** A JSON file names the action, adapter, target (`kind`, `identifier`),
  acting identity (`provider`, `principal`), exact operation and parameters, blast radius and
  recovery plan (`plan`, `trigger`: `on-failure` or `always`). A missing, empty or unknown
  field refuses before any adapter is called.
- **Identity (step 1).** The adapter checks the acting identity read-only; a mismatch refuses.
- **Plan (step 2).** `ccon r4-run <action.json> --plan` prepares the plan with no side effect
  and records it with its SHA-256 under `<conductor home>/r4-runs/<run id>/`.
- **Stop and approve (steps 3–4).** `ccon r4-run <action.json> --plan-sha256 <sha256>
  --owner-hello-sha256 <sha256>` re-plans and refuses if the plan differs from the one the owner
  reviewed. It binds the declaration, observed identity, operation, blast radius, recovery,
  plan digest, owner key fingerprint and a short expiry into one digest; asks the owner in an
  interactive terminal (a non-interactive process cannot approve); issues a one-use in-process
  grant; and requires a fresh owner Windows Hello signature over that binding, verified
  against the independently recorded fingerprint of the enrolled key. Agents can verify but
  never approve.
- **Execute (step 5).** The declaration, identity and plan are re-checked; any drift or
  expiry refuses without spending the grant. Otherwise the grant is spent, the adapter
  executes once, the result is verified, and recovery runs when execution failed, was
  ambiguous or did not verify, or when the declaration asks for it. A spent grant cannot be
  replayed; any retry needs a new plan and approval.
- **Record (step 6).** Every run, including refusals, writes `r4-run.json` beside the plan.

Only the owner-local `local-marker` adapter can execute: it creates one
`ccon-r4-canary-*.txt` file in an existing directory outside the checkout and Code Conductor
home, verifies it, and removes it only if it still has the planned content. The `azure`,
`aws` and `google-cloud` adapters are placeholders that are refused before any call; no
R4 path uses a cloud credential or the network. A live cloud R4 adapter needs a separate,
explicit owner authorization of a named target, identity, operation and recovery.

**Owner verification.** On 2026-12-22 the owner ran the `local-marker` canary
(`tests/r4-harness/Start-R4Canary.ps1`) on the owner's host from main at `12ddc9c`, and it
completed. The identity check, plan-digest binding, interactive approval, fresh Windows Hello
signature, execution, verification and recovery all succeeded. R4 is enabled only for that
owner-local action. Cloud and other external adapters stay refused. See the
[scenario table](HANDOFFS.md#owner-verification-and-scenarios-2026-12-22).
