#!/usr/bin/env node
// A pretend Perplexity CLI. It replays documented events and exit codes, and appends every
// call to calls.jsonl beside itself. The status answers have the shape a real client gave
// (2026.12.25, 2026-12-26), with made-up values. Its behaviour comes from scenario.json beside itself.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(join(here, 'scenario.json'), 'utf8'));
const line = args.join(' ');
const reply = (value, code = 0) => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exitCode = code; };
const record = (extra = {}) => appendFileSync(join(here, 'calls.jsonl'), `${JSON.stringify({ args, ...extra })}\n`);

if (!line.startsWith('computer exec')) {
  record();
  const override = scenario.probes?.[line];
  if (override) reply(override.out ?? '', override.code ?? 0);
  else if (line === '--version') reply('perplexity 2026.12.25\n');
  else if (line === 'account status --json') reply({"signed_in": true, "email": "owner@example.invalid", "org_uuid": null, "environment": "prod", "capabilities": {"standing": "consumer", "unknown_reason": null, "last_known": false, "plan": {"tier": "pro", "status": "active"}, "organization": null, "computer": {"state": "allowed", "allowed": true, "denial_reason": null, "budget_type": "quota", "out_of_credits": true, "out_of_budget": false}, "features": {"always_incognito": false}}});
  else if (line === 'computer status --json') reply({"account": "owner@example.invalid", "environment": "prod", "target": "cloud", "device_id": null, "version": "2026.12.25"});
  else if (line === 'login --status') reply({ state: 'sign_in_required', code: 'sign_in_required' }, 3);
  else if (line === 'device list --json') reply([]);
  else if (line.startsWith('computer session stop ')) reply('', scenario.stopCode ?? 0);
  else reply('', 2);
} else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  record({ prompt, cwd: process.cwd(), config: readFileSync(process.env.PERPLEXITY_CLI_CONFIG, 'utf8'), env: Object.keys(process.env).filter((name) => /^(PERPLEXITY|PPLX|DO_NOT)/.test(name)).sort() });
  if (scenario.writes) writeFileSync(join(process.cwd(), 'planted.txt'), 'x');
  let seq = 0;
  for (const event of scenario.events ?? []) {
    if (typeof event === 'string') process.stdout.write(event);
    else process.stdout.write(`${JSON.stringify({ schema_version: 1, seq: (seq += 1), ...event })}\n`);
  }
  process.on('SIGINT', () => { if (scenario.cancelsOnInterrupt) process.stdout.write(`${JSON.stringify({ schema_version: 1, seq: seq + 1, type: 'turn.cancelled', turn_key: 't1', by: 'exec' })}\n`); process.exit(130); });
  if (scenario.hang) setInterval(() => undefined, 1000);
  else process.exitCode = scenario.exit ?? 0;
}
