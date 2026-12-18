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

import { Document, Filter } from 'mongodb';
import { findDocuments, findOneDocument } from './helper';
import {
  activityCollections,
  activityState,
  deletePushWithActivity,
  initializeRepoActivity,
} from './repoActivity';
export { getRepoPushRollupsByCanonicalUrl, rebuildRepoPushRollups } from './repoActivity';
import { Action } from '../../proxy/actions';
import { pushListProjection } from '../pushProjection';
import { compactPush, restorePush } from '../pushStorage';
import { PushPage, PushQuery } from '../types';
import { pushListSort, resolvePushPage } from '../pushPage';
import { pickPushFilter, toEqFilter } from '../queryFilter';
import { CompletedAttestation, Rejection } from '../../proxy/processors/types';
import { buildUserProfilePushFilter } from '../userProfilePushQuery';
import {
  isPushPending,
  pendingPushFilter,
  PendingOptions,
  PushNotPendingError,
} from '../pushState';

const collectionName = 'pushes';

const defaultPushQuery: Partial<PushQuery> = {
  error: false,
  blocked: true,
  allowPush: false,
  authorised: false,
  type: 'push',
};

const findPushList = (filter: Filter<Document>, page?: PushPage): Promise<Action[]> => {
  const { limit, skip } = resolvePushPage(page);
  return findDocuments<Action>(
    collectionName,
    { ...filter, '_activity.deleted': { $ne: true } },
    {
      projection: pushListProjection,
      sort: pushListSort,
      skip,
      ...(limit !== undefined ? { limit } : {}),
    },
  );
};

export const getPushes = async (
  query: Partial<PushQuery> = defaultPushQuery,
  page?: PushPage,
): Promise<Action[]> => findPushList(toEqFilter(pickPushFilter(query)), page);

export const getPushesForUserProfile = async (
  emailVariants: string[],
  profileUsername: string,
  page?: PushPage,
): Promise<Action[]> =>
  findPushList(buildUserProfilePushFilter(emailVariants, profileUsername), page);

export const getPush = async (id: string): Promise<Action | null> => {
  const doc = await findOneDocument<Action>(collectionName, {
    id,
    '_activity.deleted': { $ne: true },
  });
  return doc ? restorePush(doc) : null;
};

export const deletePush = async function (id: string): Promise<void> {
  await deletePushWithActivity(id);
};

const buildAuditUpdate = (action: Action) => {
  const data = JSON.parse(JSON.stringify(compactPush(action)));
  delete data._id;
  delete data._activity;
  if (typeof data.id !== 'string') {
    throw new Error('Invalid id');
  }
  const unset: Record<string, ''> =
    data._lastStepIndex === undefined ? { _lastStepIndex: '' } : { lastStep: '' };
  const activity = activityState(action);
  return {
    id: data.id as string,
    update: {
      $set: {
        ...data,
        '_activity.key': activity.key,
        '_activity.tab': activity.tab,
        '_activity.timestamp': activity.timestamp,
        '_activity.revision': activity.revision,
        '_activity.dirty': true,
        '_activity.deleted': false,
      },
      $addToSet: { '_activity.keys': activity.key },
      $unset: unset,
    },
  };
};

export const writeAudit = async (action: Action): Promise<void> => {
  await initializeRepoActivity();
  const { id, update } = buildAuditUpdate(action);
  const { pushes: collection } = await activityCollections();
  await collection.updateOne({ id }, update, { upsert: true });
};

/**
 * Apply a review decision only if the stored push is still pending. The
 * pending predicate is part of the update filter, so MongoDB evaluates it and
 * applies the change in a single atomic document update: of two concurrent
 * decisions on the same push, only the first can match.
 */
const decidePendingPush = async (
  id: string,
  mutate: (action: Action) => void,
  options?: PendingOptions,
): Promise<void> => {
  const action = await getPush(id);
  if (!action) {
    throw new Error(`push ${id} not found`);
  }
  if (!isPushPending(action, options)) {
    throw new PushNotPendingError(id);
  }
  mutate(action);
  await initializeRepoActivity();
  const { update } = buildAuditUpdate(action);
  const { pushes: collection } = await activityCollections();
  const result = await collection.updateOne(
    { id, '_activity.deleted': { $ne: true }, ...pendingPushFilter(options) },
    update,
    { upsert: false },
  );
  if (result.matchedCount === 0) {
    throw new PushNotPendingError(id);
  }
};

export const authorise = async (
  id: string,
  attestation?: CompletedAttestation,
): Promise<{ message: string }> => {
  await decidePendingPush(id, (action) => {
    action.authorised = true;
    action.canceled = false;
    action.rejected = false;
    action.attestation = attestation;
  });
  return { message: `authorised ${id}` };
};

export const reject = async (id: string, rejection: Rejection): Promise<{ message: string }> => {
  await decidePendingPush(
    id,
    (action) => {
      action.authorised = false;
      action.canceled = false;
      action.rejected = true;
      action.rejection = rejection;
    },
    { automatedRejection: rejection?.automated === true },
  );
  return { message: `reject ${id}` };
};

export const cancel = async (id: string): Promise<{ message: string }> => {
  await decidePendingPush(id, (action) => {
    action.authorised = false;
    action.canceled = true;
    action.rejected = false;
  });
  return { message: `canceled ${id}` };
};
