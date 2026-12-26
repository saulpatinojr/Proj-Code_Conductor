#!/bin/sh
# Answers the pretend client's routine checks quickly; everything else goes to
# fake-perplexity.mjs. A `probes` file beside this script means a check has a special answer.
here=$(dirname "$0")
if [ ! -e "$here/probes" ]; then
  code=0
  case "$*" in
    '--version') out='perplexity 2026.12.25' ;;
    'account status --json') out='{"signed_in":true,"email":"owner@example.invalid","org_uuid":null,"environment":"prod","capabilities":{"standing":"consumer","unknown_reason":null,"last_known":false,"plan":{"tier":"pro","status":"active"},"organization":null,"computer":{"state":"allowed","allowed":true,"denial_reason":null,"budget_type":"quota","out_of_credits":true,"out_of_budget":false},"features":{"always_incognito":false}}}' ;;
    'computer status --json') out='{"account":"owner@example.invalid","environment":"prod","target":"cloud","device_id":null,"version":"2026.12.25"}' ;;
    'login --status') out='{"state":"sign_in_required","code":"sign_in_required"}'; code=3 ;;
    'device list --json') out='[]' ;;
    *) exec node "$here/fake-perplexity.mjs" "$@" ;;
  esac
  printf '{"args":["%s"]}\n' "$*" >> "$here/calls.jsonl"
  printf '%s\n' "$out"
  exit $code
fi
exec node "$here/fake-perplexity.mjs" "$@"
