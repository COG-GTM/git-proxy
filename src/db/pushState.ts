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

import { Action } from '../proxy/actions/Action';

type PushReviewState = Pick<
  Action,
  'blocked' | 'authorised' | 'rejected' | 'canceled' | 'error' | 'autoRejected'
>;

/**
 * A push is awaiting review only while it is blocked for authorisation and no
 * decision (approval, rejection, cancellation, auto-rejection) or error has been
 * recorded on it. Review decisions are only ever applied to pending pushes.
 */
export interface PendingOptions {
  /**
   * The system recording the rejection a pre-receive hook decided on: the push
   * carries `autoRejected` and is otherwise still awaiting its decision.
   */
  automatedRejection?: boolean;
}

export const isPushPending = (
  push: Partial<PushReviewState> | null | undefined,
  { automatedRejection = false }: PendingOptions = {},
): boolean =>
  !!push &&
  push.blocked === true &&
  push.authorised !== true &&
  push.rejected !== true &&
  push.canceled !== true &&
  push.error !== true &&
  (automatedRejection ? push.autoRejected === true : push.autoRejected !== true);

/** Query matching the same records as {@link isPushPending}, for NeDB and MongoDB filters. */
export const PENDING_PUSH_FILTER = {
  blocked: true,
  authorised: { $ne: true },
  rejected: { $ne: true },
  canceled: { $ne: true },
  error: { $ne: true },
  autoRejected: { $ne: true },
} as const;

/** Query matching the same records as {@link isPushPending} with the given options. */
export const pendingPushFilter = ({ automatedRejection = false }: PendingOptions = {}) => ({
  ...PENDING_PUSH_FILTER,
  autoRejected: automatedRejection ? true : { $ne: true },
});

/** Thrown by a sink when a review decision targets a push that is no longer pending. */
export class PushNotPendingError extends Error {
  constructor(id: string) {
    super(`push ${id} is not pending review`);
    this.name = 'PushNotPendingError';
  }
}
