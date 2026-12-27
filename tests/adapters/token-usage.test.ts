import { describe, expect, it } from 'vitest';
import { parseTokenUsage } from '../../packages/adapters/src/index.js';

// The field names these fixtures carry were verified against the clients installed for this
// build (Claude Code 2.1.356, codex-cli 0.166.0) and the repository's documented Codex event
// fixture (tests/adapters/final-message.test.ts). No client is run here.
const line = (event: object): string => JSON.stringify(event);

describe('token usage from documented client output (#342 phase 1)', () => {
  it('reads Claude Code result usage, including when cache token fields are present', () => {
    const stdout = JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, num_turns: 2,
      result: 'Done.',
      usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 800, output_tokens: 450, server_tool_use: { web_search_requests: 0 } },
    });
    expect(parseTokenUsage('claude', stdout)).toEqual({ input: 1200, output: 450, source: 'claude:result.usage' });
    // The cache figures the client also emits are not recorded; input/output are what the ledger carries.
    expect(parseTokenUsage('claude', JSON.stringify({ usage: { input_tokens: 0, output_tokens: 0 } }))).toEqual({ input: 0, output: 0, source: 'claude:result.usage' });
  });

  it('reads nothing from a Claude result without parseable usage', () => {
    expect(parseTokenUsage('claude', JSON.stringify({ type: 'result', subtype: 'success', result: 'Done.' }))).toBeUndefined();
    expect(parseTokenUsage('claude', JSON.stringify({ usage: { input_tokens: 5 } }))).toBeUndefined();
    expect(parseTokenUsage('claude', JSON.stringify({ usage: { input_tokens: -1, output_tokens: 2 } }))).toBeUndefined();
    expect(parseTokenUsage('claude', JSON.stringify({ usage: { input_tokens: 1.5, output_tokens: 2 } }))).toBeUndefined();
    expect(parseTokenUsage('claude', JSON.stringify({ usage: 'none' }))).toBeUndefined();
    expect(parseTokenUsage('claude', 'plain text')).toBeUndefined();
    expect(parseTokenUsage('claude', '')).toBeUndefined();
  });

  it('reads the newest Codex token_count total, never adding readings', () => {
    const usage = (input: number, output: number) => ({ input_tokens: input, cached_input_tokens: 10, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 5, total_tokens: input + output });
    const events = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'token_count', info: { total_token_usage: usage(100, 20), last_token_usage: usage(100, 20), model_context_window: 200000 } },
      { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Working.' } },
      { type: 'token_count', info: { total_token_usage: usage(350, 90), last_token_usage: usage(250, 70), model_context_window: 200000 } },
      { type: 'turn.completed' },
    ].map(line).join('\n');
    expect(parseTokenUsage('codex', events)).toEqual({ input: 350, output: 90, source: 'codex:token_count.total_token_usage' });
  });

  it('falls back to the documented turn.completed usage when no token_count event appears', () => {
    // The shape the repository's own event fixture carries (final-message.test.ts).
    const events = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Done.' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ].map(line).join('\n');
    expect(parseTokenUsage('codex', events)).toEqual({ input: 1, output: 1, source: 'codex:turn.completed.usage' });
    // A token_count reading replaces the turn.completed figure even when it appears after it.
    const both = `${events}\n${line({ type: 'token_count', info: { total_token_usage: { input_tokens: 7, output_tokens: 3 } } })}`;
    expect(parseTokenUsage('codex', both)).toEqual({ input: 7, output: 3, source: 'codex:token_count.total_token_usage' });
  });

  it('skips unreadable lines and reads nothing without parseable counts', () => {
    expect(parseTokenUsage('codex', 'not json\n{broken\n')).toBeUndefined();
    expect(parseTokenUsage('codex', line({ type: 'token_count' }))).toBeUndefined();
    expect(parseTokenUsage('codex', line({ type: 'token_count', info: { total_token_usage: { input_tokens: 3 } } }))).toBeUndefined();
    expect(parseTokenUsage('codex', line({ type: 'token_count', info: { total_token_usage: { input_tokens: -2, output_tokens: 1 } } }))).toBeUndefined();
    expect(parseTokenUsage('codex', line({ type: 'turn.completed' }))).toBeUndefined();
    expect(parseTokenUsage('codex', '')).toBeUndefined();
  });

  it('reads nothing for a harness whose client does not emit tokens in this form', () => {
    // Kiro usage arrives as protocol reports on the outcome, not as stdout text.
    expect(parseTokenUsage('kiro', JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }))).toBeUndefined();
    expect(parseTokenUsage('internal-validator', 'anything')).toBeUndefined();
  });
});