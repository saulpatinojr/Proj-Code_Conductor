import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listSavedPlans, PLAN_STORE_LIMIT, planReviewMarkdown, readSavedPlan, savePlan } from '../../packages/apm-adapter/src/install-plan-store.js';
import type { InstallPlan } from '../../packages/apm-adapter/src/install-plan.js';
import { reference } from '../../packages/apm-adapter/src/projection-preview.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function store(): string { const root = mkdtempSync(join(tmpdir(), 'cc-plan-store-')); roots.push(root); return join(root, 'apm-install', 'plans'); }
const hex = (n: number) => n.toString(16).padStart(64, '0');
function plan(digest: string, repository = '/repo', overrides: Partial<InstallPlan> = {}): InstallPlan {
  return {
    repository, target: 'codex', apmVersion: '0.40.0', pack: reference('github-expert-engineer-pack'), packs: [reference('github-expert-engineer-pack')],
    metadata: [{ path: 'apm.yml', operation: 'add', afterSha256: 'a'.repeat(64), after: 'name: repo\n' }, { path: '.gitignore', operation: 'unchanged', beforeSha256: 'b'.repeat(64), afterSha256: 'b'.repeat(64), after: 'dist/\n' }],
    projections: [{ path: '.agents/skills/x/SKILL.md', operation: 'add', afterSha256: 'c'.repeat(64), after: '# x\n' }, { path: '.codex/agents/y.toml', operation: 'replace', beforeSha256: 'd'.repeat(64), afterSha256: 'e'.repeat(64), after: 'y' }],
    blocked: [], audit: { status: 0, outputSha256: 'f'.repeat(64) }, digest, scope: 'staged-install-plan', ...overrides,
  };
}

describe.skipIf(process.platform === 'win32')('saved install plans', () => {
  it('saves owner-private plans and lists only this repository\'s, newest first, with operation counts', () => {
    const directory = store();
    const first = savePlan(plan(hex(1)), directory);
    savePlan(plan(hex(2), '/other'), directory);
    savePlan(plan(hex(3), '/repo', { blocked: ['x: conflict'] }), directory);
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(readSavedPlan(hex(1), directory)?.plan.digest).toBe(hex(1));
    const listed = listSavedPlans('/repo', directory);
    expect(listed.map((item) => item.digest).sort()).toEqual([hex(1), hex(3)]);
    expect(listed.find((item) => item.digest === hex(1))).toMatchObject({ counts: { add: 2, replace: 1, remove: 0, unchanged: 1 }, blocked: 0, pack: reference('github-expert-engineer-pack') });
    expect(listed.find((item) => item.digest === hex(3))?.blocked).toBe(1);
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
  it('ignores files that are not a plan for their own digest, and malformed digests', () => {
    const directory = store();
    savePlan(plan(hex(1)), directory);
    writeFileSync(join(directory, `${hex(2)}.json`), JSON.stringify({ savedAt: 'x', plan: plan(hex(9)) }));
    writeFileSync(join(directory, `${hex(4)}.json`), '{ not json');
    writeFileSync(join(directory, `${hex(5)}.json`), JSON.stringify({ savedAt: 'x', plan: { ...plan(hex(5)), scope: 'something-else' } }));
    expect(listSavedPlans('/repo', directory).map((item) => item.digest)).toEqual([hex(1)]);
    expect(readSavedPlan('../escape', directory)).toBeUndefined();
    expect(readSavedPlan(hex(2), directory)).toBeUndefined();
    expect(listSavedPlans('/repo', join(directory, 'missing'))).toEqual([]);
  });
  it(`keeps only the newest ${PLAN_STORE_LIMIT} plans`, () => {
    const directory = store();
    for (let index = 1; index <= PLAN_STORE_LIMIT + 3; index += 1) {
      const path = savePlan(plan(hex(index)), directory);
      utimesSync(path, index, index);
    }
    savePlan(plan(hex(1000)), directory);
    const kept = readdirSync(directory);
    expect(kept).toHaveLength(PLAN_STORE_LIMIT);
    expect(kept).toContain(`${hex(1000)}.json`);
    expect(kept).not.toContain(`${hex(1)}.json`);
  });
  it('refuses to save a plan without a valid digest', () => {
    expect(() => savePlan(plan('../../x'), store())).toThrow(/valid digest/);
  });
});

describe('planReviewMarkdown', () => {
  it('lists every file and the metadata after-content, and says the plan is not approval', () => {
    const text = planReviewMarkdown(plan(hex(1)), '2026-12-10T00:00:00.000Z');
    expect(text).toContain(`**Plan digest:** \`${hex(1)}\``);
    expect(text).toContain('It is not approved yet');
    expect(text).toContain('| add | `.agents/skills/x/SKILL.md` |');
    expect(text).toContain('| replace | `.codex/agents/y.toml` |');
    expect(text).toContain('```yaml\nname: repo\n```');
    expect(text).not.toContain('Blocking conflicts');
  });
  it('keeps hostile file content inside its fence and table cells on one line', () => {
    const hostile = 'a\n````\n# Injected heading\n```';
    const text = planReviewMarkdown(plan(hex(1), '/repo', { metadata: [{ path: 'apm.yml', operation: 'add', afterSha256: 'a'.repeat(64), after: hostile }], blocked: ['x|y\n# not a heading'] }));
    expect(text).toContain(`\`\`\`\`\`yaml\n${hostile}\n\`\`\`\`\``);
    expect(text).toContain('- x\\|y # not a heading');
    expect(text).toContain('**Blocked.**');
  });
  it('escapes a backslash before a pipe so an existing escape cannot reopen the cell', () => {
    const text = planReviewMarkdown(plan(hex(1), '/repo', { blocked: ['a\\|b'] }));
    expect(text).toContain('- a\\\\\\|b');
    expect(text).not.toContain('- a\\|b');
  });
});
