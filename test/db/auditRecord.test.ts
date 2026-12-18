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

import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_ID_PREFIX,
  ATTEMPT_MAX_STEPS,
  ATTEMPT_MAX_TAGS,
  ATTEMPT_TEXT_MAX,
  buildAttemptRecord,
  hasVerifiedPusher,
  isProtectedRecord,
  planAuditRecord,
} from '../../src/db/auditRecord';
import { Action, RequestType, Step } from '../../src/proxy/actions';

const URL = 'https://github.com/finos/audit-record.git';

const makeAction = (overrides: Partial<Action> = {}): Action => {
  const action = new Action('push-id', RequestType.PUSH, 'POST', 1000, URL);
  action.branch = 'refs/heads/main';
  action.commitFrom = 'a'.repeat(40);
  action.commitTo = 'b'.repeat(40);
  action.commitData = [
    {
      tree: 't',
      parent: 'p',
      author: 'Author',
      committer: 'Committer',
      authorEmail: 'author@example.com',
      committerEmail: 'committer@example.com',
      commitTimestamp: '1',
      message: 'm'.repeat(10_000),
    },
  ];
  const step = new Step('diff', false, null, false, null, 'diff content');
  step.log('diff log');
  action.addStep(step);
  return Object.assign(action, overrides);
};

const verified = (user: string, overrides: Partial<Action> = {}) =>
  makeAction({ user, userEmail: `${user}@example.com`, pusherVerified: true, ...overrides });

const approved = (user: string) =>
  verified(user, {
    authorised: true,
    attestation: {
      answers: [],
      timestamp: new Date(0),
      reviewer: { username: 'reviewer', email: 'reviewer@example.com' },
    },
  });

describe('auditRecord', () => {
  describe('hasVerifiedPusher', () => {
    it('requires both pusherVerified and a user', () => {
      expect(hasVerifiedPusher(verified('alice'))).toBe(true);
      expect(hasVerifiedPusher(makeAction({ user: 'alice' }))).toBe(false);
      expect(hasVerifiedPusher(makeAction({ pusherVerified: true }))).toBe(false);
    });
  });

  describe('isProtectedRecord', () => {
    it('protects approved and pending records only', () => {
      expect(isProtectedRecord(approved('alice'))).toBe(true);
      expect(isProtectedRecord(verified('alice', { blocked: true }))).toBe(true);
      expect(isProtectedRecord(verified('alice', { error: true }))).toBe(false);
      expect(isProtectedRecord({ ...approved('alice'), error: true } as Action)).toBe(true);
      expect(isProtectedRecord(verified('alice', { rejected: true }))).toBe(false);
      expect(isProtectedRecord(verified('alice', { canceled: true }))).toBe(false);
    });
  });

  describe('planAuditRecord', () => {
    it('stores a non-push request such as ref discovery as it is', () => {
      const discovery = new Action('1000', RequestType.DEFAULT, 'GET', 1000, URL);
      expect(planAuditRecord(discovery, null)).toBe(discovery);
      expect(discovery.error).toBe(false);
    });

    it('stores a verified push under its push ID when nothing is stored yet', () => {
      const action = verified('alice', { blocked: true });
      expect(planAuditRecord(action, null)).toBe(action);
    });

    it('lets the same verified pusher replace their own approved or pending record', () => {
      const action = verified('ALICE', { blocked: true });
      expect(planAuditRecord(action, approved('alice'))).toBe(action);
      expect(planAuditRecord(action, verified('alice', { blocked: true }))).toBe(action);
    });

    it('lets a verified pusher replace a record that is no longer approved or pending', () => {
      const action = verified('bob', { blocked: true });
      expect(planAuditRecord(action, verified('alice', { rejected: true }))).toBe(action);
      expect(planAuditRecord(action, verified('alice', { error: true }))).toBe(action);
    });

    it('lets a verified pusher replace a pending record written without a verified pusher', () => {
      const action = verified('bob', { blocked: true });
      const legacy = makeAction({ user: 'John Doe', blocked: true });
      expect(planAuditRecord(action, legacy)).toBe(action);
    });

    it('diverts a different verified pusher away from an approved or pending record', () => {
      const action = verified('bob', { blocked: true });
      for (const existing of [approved('alice'), verified('alice', { blocked: true })]) {
        const record = planAuditRecord(action, existing);
        expect(record).not.toBe(action);
        expect(record.id).not.toBe(action.id);
        expect(record).toMatchObject({
          attemptOf: action.id,
          attemptReason: 'protected-record',
          user: 'bob',
          pusherVerified: true,
          error: true,
        });
      }
    });

    it('always diverts an unverified request, even when nothing is stored', () => {
      const action = makeAction({ user: 'claimed-from-commit', error: true });
      for (const existing of [null, approved('alice')]) {
        const record = planAuditRecord(action, existing);
        expect(record.id.startsWith(ATTEMPT_ID_PREFIX)).toBe(true);
        expect(record).toMatchObject({
          attemptOf: action.id,
          attemptReason: 'unverified-pusher',
          pusherVerified: false,
        });
        expect(record.user).toBeUndefined();
      }
    });
  });

  describe('buildAttemptRecord', () => {
    it('keeps step outcomes and drops commit data, diffs and logs', () => {
      const action = makeAction({ errorMessage: 'Push blocked: no credentials' });
      action.addStep(new Step('resolveUserFromToken', true, 'Push blocked: no credentials'));
      const record = buildAttemptRecord(action, 'unverified-pusher');

      expect(record.commitData).toEqual([]);
      expect(record.steps.map((s) => s.stepName)).toEqual(['diff', 'resolveUserFromToken']);
      expect(record.steps.every((s) => s.content === null && s.logs.length === 0)).toBe(true);
      expect(record.lastStep).toBeUndefined();
      expect(record.errorMessage).toBe('Push blocked: no credentials');
      expect(JSON.stringify(record)).not.toContain('diff content');
      expect(JSON.stringify(record)).not.toContain('mmmm');
    });

    it('bounds every copied field so the record stays small', () => {
      const huge = 'x'.repeat(ATTEMPT_TEXT_MAX * 10);
      const action = makeAction({
        errorMessage: huge,
        blockedMessage: huge,
        branch: huge,
        tags: Array.from({ length: ATTEMPT_MAX_TAGS * 5 }, () => huge),
      });
      action.steps = Array.from(
        { length: ATTEMPT_MAX_STEPS * 2 },
        () => new Step(huge, true, huge, true, huge, huge),
      );
      const record = buildAttemptRecord(action, 'unverified-pusher');

      expect(record.errorMessage).toHaveLength(ATTEMPT_TEXT_MAX);
      expect(record.tags).toHaveLength(ATTEMPT_MAX_TAGS);
      expect(record.steps).toHaveLength(ATTEMPT_MAX_STEPS);
      expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThan(400_000);
    });

    it('explains the reason when the action carries no error message', () => {
      expect(buildAttemptRecord(makeAction(), 'protected-record').errorMessage).toContain(
        'already holds an approved or pending push',
      );
    });
  });
});
