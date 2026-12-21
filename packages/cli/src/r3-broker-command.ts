import { createHmac } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalApprover } from './approval-prompt.js';
import { brokerR3OwnerApproval, parseR3ApproveArgs } from './r3-owner-approval.js';

export async function r3Approve(args: string[]): Promise<number> {
  const nonce = process.env.R3_BROKER_NONCE;
  const keyHex = process.env.R3_BROKER_KEY;
  delete process.env.R3_BROKER_NONCE;
  delete process.env.R3_BROKER_KEY;
  if ((nonce !== undefined || keyHex !== undefined) &&
      (nonce?.length !== 64 || keyHex?.length !== 64 || !/^[0-9a-f]{64}$/u.test(nonce) || !/^[0-9a-f]{64}$/u.test(keyHex))) {
    console.error('Invalid R3 broker authentication challenge.');
    return 3;
  }
  const input = parseR3ApproveArgs(args);
  const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'r3-harness');
  const result = typeof input === 'string'
    ? { kind: 'r3-owner-approval', version: 1, approved: false, consumed: false, requestId: null, bindingSha256: null, blocker: input }
    : await brokerR3OwnerApproval(input, { harnessRoot, approver: new TerminalApprover() });
  const payload = JSON.stringify(result);
  if (nonce && keyHex) {
    const key = Buffer.from(keyHex, 'hex');
    try {
      const mac = createHmac('sha256', key).update(`r3-broker-response-v1|${nonce}|${payload}`).digest('hex');
      process.stdout.write(`${JSON.stringify({ payload, mac })}\n`);
    } finally { key.fill(0); }
  } else {
    process.stdout.write(`${payload}\n`);
  }
  return result.approved ? 0 : 3;
}
