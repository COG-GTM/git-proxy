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

import { randomUUID } from 'crypto';
import { activityPrimaryStatusFromFlags } from '../activity/activityPrimaryStatus';
import { Action, RequestType, Step } from '../proxy/actions';
import { AttemptReason } from '../proxy/processors/types';
import { clipText } from './pushStorage';

/** Longest value kept for any free-text field copied onto an attempt record. */
export const ATTEMPT_TEXT_MAX = 1024;
/** Most refs (tags) copied onto an attempt record. */
export const ATTEMPT_MAX_TAGS = 20;
/** Most step summaries copied onto an attempt record. */
export const ATTEMPT_MAX_STEPS = 50;

export const ATTEMPT_ID_PREFIX = 'attempt-';

const ATTEMPT_MESSAGES: Record<AttemptReason, string> = {
  'unverified-pusher':
    'Push attempt recorded separately: the pusher was not verified, so it was not stored under its push ID.',
  'protected-record':
    'Push attempt recorded separately: its push ID already holds an approved or pending push from another pusher.',
};

const clip = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') return null;
  return clipText(value, ATTEMPT_TEXT_MAX);
};

/**
 * True when the user on the action came from a session or an SCM-vouched credential during
 * this chain run (see `Action.pusherVerified`), never from the pushed objects.
 * @param {Action} action the audited action
 * @return {boolean} whether the pusher was verified
 */
export const hasVerifiedPusher = (action: Action): boolean =>
  action.pusherVerified === true && typeof action.user === 'string' && action.user.length > 0;

/**
 * Approved or awaiting review: the records whose decision and attestation must survive a
 * later request that resolves to the same content-derived push ID.
 * @param {Action} push a stored push
 * @return {boolean} whether the record is protected from replacement
 */
export const isProtectedRecord = (push: Action): boolean => {
  // An approval stays in force while the record also carries an error flag (approval does
  // not clear it), so check it directly rather than through the error-first status.
  if (push.authorised === true && push.rejected !== true && push.canceled !== true) return true;
  const status = activityPrimaryStatusFromFlags(push);
  return status === 'pending' || status === 'approved';
};

const isSameUser = (action: Action, existing: Action): boolean =>
  action.user!.toLowerCase() === existing.user!.toLowerCase();

/**
 * Small audit record for a request that must not be stored under its push ID: a fresh ID,
 * `attemptOf` linking to the push ID it targeted, step outcomes without logs or content, and
 * no commit, diff or pack data. Pusher identity is kept only when it was verified.
 * @param {Action} action the audited action
 * @param {AttemptReason} reason why it is recorded separately
 * @return {Action} the record to persist
 */
export const buildAttemptRecord = (action: Action, reason: AttemptReason): Action => {
  const record = new Action(
    `${ATTEMPT_ID_PREFIX}${randomUUID()}`,
    action.type,
    action.method,
    action.timestamp,
    action.url,
  );
  record.actionType = action.actionType;
  record.branch = clip(action.branch) ?? undefined;
  if (Array.isArray(action.tags)) {
    record.tags = action.tags.slice(0, ATTEMPT_MAX_TAGS).map((tag) => clip(tag) ?? '');
  }
  record.commitFrom = clip(action.commitFrom) ?? undefined;
  record.commitTo = clip(action.commitTo) ?? undefined;
  record.protocol = action.protocol;
  record.error = true;
  record.errorMessage = clip(action.errorMessage) ?? ATTEMPT_MESSAGES[reason];
  record.blocked = action.blocked === true;
  record.blockedMessage = clip(action.blockedMessage);
  record.pusherVerified = hasVerifiedPusher(action);
  if (record.pusherVerified) {
    record.user = clip(action.user) ?? undefined;
    record.userEmail = clip(action.userEmail) ?? undefined;
  }
  record.attemptOf = action.id;
  record.attemptReason = reason;
  record.commitData = [];
  record.steps = (action.steps ?? [])
    .slice(0, ATTEMPT_MAX_STEPS)
    .map(
      (step) =>
        new Step(
          clip(step.stepName) ?? 'unknown',
          step.error === true,
          clip(step.errorMessage),
          step.blocked === true,
          clip(step.blockedMessage),
        ),
    );
  return record;
};

/**
 * Chooses what the audit post-processor persists for a chain run.
 *
 * - Unverified pusher: always a separate attempt record. It never touches the push ID, so an
 *   unauthenticated receive-pack request cannot overwrite an approved or pending push, and it
 *   never stores commit data.
 * - Verified pusher, push ID holds an approved/pending record of a different verified pusher:
 *   a separate attempt record, so that record's decision and attestation survive.
 * - Otherwise the full action, stored under its push ID as before. This includes replacing a
 *   record written before pusher verification existed: such records cannot be approved and
 *   their approvals are never reused, and a fresh verified push is how they are superseded.
 * @param {Action} action the audited action
 * @param {Action | null} existing the record currently stored under `action.id`
 * @return {Action} the record to persist
 */
export const planAuditRecord = (action: Action, existing: Action | null): Action => {
  // Only pushes get a content-derived ID; other requests (e.g. ref discovery) are keyed by
  // timestamp, carry no commits and have no pusher to verify.
  if (action.type !== RequestType.PUSH) {
    return action;
  }
  if (!hasVerifiedPusher(action)) {
    return buildAttemptRecord(action, 'unverified-pusher');
  }
  if (
    existing &&
    isProtectedRecord(existing) &&
    hasVerifiedPusher(existing) &&
    !isSameUser(action, existing)
  ) {
    return buildAttemptRecord(action, 'protected-record');
  }
  return action;
};
