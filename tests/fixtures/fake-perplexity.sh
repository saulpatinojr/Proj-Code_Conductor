#!/bin/sh
# Answers the pretend client's routine checks quickly; everything else goes to
# fake-perplexity.mjs. A `probes` file beside this script means a check has a special answer.
here=$(dirname "$0")
if [ ! -e "$here/probes" ]; then
  code=0
  case "$*" in
    '--version') out='perplexity 2026.12.25' ;;
    'account status --json') out='{"email":"owner@example.invalid"}' ;;
    'computer status --json') out='{"access":true}' ;;
    'login --status') out='{"state":"sign_in_required","code":"sign_in_required"}'; code=3 ;;
    'device list --json') out='{"devices":[]}' ;;
    'computer connectors list --json') out='{"connectors":[]}' ;;
    'computer credentials list --json') out='{"credentials":[]}' ;;
    'computer skills --json') out='{"skills":[{"name":"skill:research"}]}' ;;
    *) exec node "$here/fake-perplexity.mjs" "$@" ;;
  esac
  printf '{"args":["%s"]}\n' "$*" >> "$here/calls.jsonl"
  printf '%s\n' "$out"
  exit $code
fi
exec node "$here/fake-perplexity.mjs" "$@"
