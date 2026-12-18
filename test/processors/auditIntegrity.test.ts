/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { deflateSync } from 'zlib';
import { Request } from 'express';
import * as db from '../../src/db';
import { exec as parsePush } from '../../src/proxy/processors/pre-processor/parsePush';
import { exec as resolveUserFromToken } from '../../src/proxy/processors/push-action/resolveUserFromToken';
import { exec as audit } from '../../src/proxy/processors/post-processor/audit';
import { Action, RequestType } from '../../src/proxy/actions';
import { attemptAutoApproval, attemptAutoRejection } from '../../src/proxy/actions/autoActions';
import { FLUSH_PACKET, PACK_SIGNATURE } from '../../src/proxy/constants';

const REPO_URL = 'https://github.com/finos/audit-integrity.git';
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const attestation = {
  answers: [{ label: 'Reviewed', checked: true }],
  timestamp: new Date('2026-01-01T00:00:00Z'),
  reviewer: { username: 'reviewer', email: 'reviewer@example.com' },
};

const objectHeader = (type: number, size: number): Buffer => {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  size >>= 4;
  if (size > 0) byte |= 0x80;
  bytes.push(byte);
  while (size > 0) {
    let next = size & 0x7f;
    size >>= 7;
    if (size > 0) next |= 0x80;
    bytes.push(next);
  }
  return Buffer.from(bytes);
};

/** A receive-pack body updating refs/heads/main from OLD to NEW with one commit. */
const receivePackBody = (message: string): Buffer => {
  const refLine = `${OLD} ${NEW} refs/heads/main\0report-status\n`;
  const pktLine = Buffer.concat([
    Buffer.from((refLine.length + 4).toString(16).padStart(4, '0'), 'ascii'),
    Buffer.from(refLine, 'ascii'),
    Buffer.from(FLUSH_PACKET, 'ascii'),
  ]);
  const commit = Buffer.from(
    `tree ${'c'.repeat(40)}\nparent ${OLD}\n` +
      'author Mallory <mallory@example.com> 1700000000 +0000\n' +
      'committer Mallory <mallory@example.com> 1700000000 +0000\n\n' +
      message,
    'utf8',
  );
  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1, 8);
  const pack = Buffer.concat([header, objectHeader(1, commit.length), deflateSync(commit)]);
  const checksum = createHash('sha1').update(pack).digest();
  return Buffer.concat([pktLine, pack, checksum]);
};

/** Runs the identity and audit stages of the push chain the way chain.ts does. */
const runChain = async (
  req: Partial<Request>,
  decision: { autoApproved?: boolean; autoRejected?: boolean } = {},
): Promise<Action> => {
  let action = new Action('pending', RequestType.PUSH, 'POST', Date.now(), REPO_URL);
  try {
    action = await parsePush(req as Request, action);
    action = await resolveUserFromToken(req as Request, action);
    if (!action.error) {
      action.blocked = true;
      action.blockedMessage = 'awaiting review';
      Object.assign(action, decision);
    }
  } finally {
    action = await audit(req as Request, action);
    if (action.autoApproved && !action.error) {
      await attemptAutoApproval(action);
    } else if (action.autoRejected) {
      await attemptAutoRejection(action);
    }
  }
  return action;
};

const attemptsFor = async (id: string): Promise<Action[]> =>
  (await db.getPushes({})).filter((push) => push.attemptOf === id);

describe('audit integrity of chain runs', () => {
  afterEach(async () => {
    for (const push of await db.getPushes({})) {
      if (push.url === REPO_URL) await db.deletePush(push.id);
    }
  });

  const verifiedPush = async (
    username: string,
    decision: { autoApproved?: boolean; autoRejected?: boolean } = {},
  ) =>
    runChain(
      {
        body: receivePackBody('legitimate change'),
        headers: {},
        user: { username, email: `${username}@example.com` },
      } as Partial<Request>,
      decision,
    );

  it('records a verified push under its push ID with commit data (success path)', async () => {
    const action = await verifiedPush('alice');
    expect(action.pusherVerified).toBe(true);
    const stored = await db.getPush(action.id);
    expect(stored).toMatchObject({ id: action.id, user: 'alice', blocked: true });
    expect(stored?.commitData).toHaveLength(1);
    expect(await attemptsFor(action.id)).toHaveLength(0);
  });

  it('keeps an approved push and its attestation when the same ref update arrives without credentials', async () => {
    const legit = await verifiedPush('alice');
    await db.authorise(legit.id, attestation);

    const attack = await runChain({
      body: receivePackBody('overwrite attempt'),
      headers: {},
    } as Partial<Request>);

    expect(attack.id).toMatch(/^attempt-/);
    expect((await db.getPush(attack.id))?.attemptOf).toBe(legit.id);
    expect(attack.error).toBe(true);
    const stored = await db.getPush(legit.id);
    expect(stored).toMatchObject({ authorised: true, user: 'alice', pusherVerified: true });
    expect(stored?.attestation?.reviewer).toEqual(attestation.reviewer);
    expect(stored?.commitData?.[0].message).toContain('legitimate change');

    const attempts = await attemptsFor(legit.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ attemptReason: 'unverified-pusher', error: true });
  });

  it('keeps a pending push when another verified user pushes the same ref update (rejection path)', async () => {
    const legit = await verifiedPush('alice');
    await verifiedPush('bob');

    const stored = await db.getPush(legit.id);
    expect(stored).toMatchObject({ user: 'alice', blocked: true, error: false });
    const attempts = await attemptsFor(legit.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ attemptReason: 'protected-record', user: 'bob' });
  });

  it('rejects the diverted push and keeps automatic decisions off the protected record', async () => {
    const legit = await verifiedPush('alice');

    const approvedByHook = await verifiedPush('bob', { autoApproved: true });
    expect(approvedByHook.error).toBe(true);
    expect(approvedByHook.autoApproved).toBe(false);
    expect(approvedByHook.errorMessage).toContain('another pusher');
    expect(approvedByHook.id).toMatch(/^attempt-/);
    expect((await db.getPush(approvedByHook.id))?.attemptOf).toBe(legit.id);
    const rejectedByHook = await verifiedPush('bob', { autoRejected: true });
    expect(rejectedByHook.autoRejected).toBe(false);

    const stored = await db.getPush(legit.id);
    expect(stored).toMatchObject({ user: 'alice', blocked: true });
    expect(stored?.authorised).toBeFalsy();
    expect(stored?.rejected).toBeFalsy();
    expect(stored?.attestation).toBeFalsy();
  });

  it('still auto-approves a verified push stored under its own push ID', async () => {
    const action = await verifiedPush('alice', { autoApproved: true });
    expect(action.error).toBe(false);
    expect((await db.getPush(action.id))?.attestation?.automated).toBe(true);
  });

  it('stores a large unauthenticated push as a small attempt record without commit data (audit path)', async () => {
    const attack = await runChain({
      body: receivePackBody('x'.repeat(4 * 1024 * 1024)),
      headers: {},
    } as Partial<Request>);

    const record = await db.getPush(attack.id);
    expect(record?.attemptOf).toBeTruthy();
    expect(await db.getPush(record!.attemptOf!)).toBeNull();
    expect(record?.commitData).toEqual([]);
    expect(record?.steps.find((s) => s.stepName === 'resolveUserFromToken')?.errorMessage).toMatch(
      /no credentials/,
    );
    expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThan(10_000);
  });
});
