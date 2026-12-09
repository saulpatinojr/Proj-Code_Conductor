# Query guard

Run the preflight with one Git or GitHub CLI command as an argument vector:

```powershell
python tools/query_guard.py -- git status --short
python tools/query_guard.py -- git --no-pager diff --no-ext-diff --no-textconv
python tools/query_guard.py -- gh pr view 123
```

The helper only classifies the exact argv it receives; it does not execute the
command. Run the same argv separately only after an `ALLOW` result. Unknown
commands fail closed. Writes in the narrow allowlist (Git add/commit/push and
GitHub PR/issue create/comment) are blocked by default. For an explicitly
authorized write, add `--interactive-approval` before `--` and type the exact
challenge in an interactive terminal. This approves only that preflight and is
not merge, release, deployment, or destructive-operation authorization.

Reset, clean, force/mirror/delete/prune push, remote-command/hook-bypass push
options, merge/rebase, PR merge/review, raw `gh api`, Git external-diff/
text-conversion/filter helpers, grep pager helpers, and other
unrecognized operations are always blocked. For an approved write, the prompt
shows the argv with common secret patterns and free-form message/body values
redacted; inspect the exact target and operation before confirming. This CLI
helper cannot intercept direct REST, GraphQL, or MCP tool calls; those remain
subject to the applicable human approval and repository policies and must not
be treated as approved by running this script.

Run its focused tests with:

```powershell
python -m unittest discover -s tests/tools -p "test_query_guard.py"
```
