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

import _ from 'lodash';
import Datastore from '@seald-io/nedb';
import { Action } from '../../proxy/actions/Action';
import { toClass } from '../helper';
import { PushPage, PushQuery, RepoPushRollupsByCanonicalUrl } from '../types';
import { pushListSort, resolvePushPage } from '../pushPage';
import { pushListProjection } from '../pushProjection';
import { pickPushFilter } from '../queryFilter';
import { compactPush, restorePush } from '../pushStorage';
import {
  RepoActivityIndex,
  pushActivity,
  pushActivityProjection,
  type PushActivityRow,
} from '../repoActivity';
import { CompletedAttestation, Rejection } from '../../proxy/processors/types';
import { handleErrorAndLog } from '../../utils/errors';
import { buildUserProfilePushFilter } from '../userProfilePushQuery';
import { isPushPending, PendingOptions, PushNotPendingError } from '../pushState';

const COMPACTION_INTERVAL = 1000 * 60 * 60 * 24; // once per day

// export for testing purposes
export let db: Datastore;
if (process.env.NODE_ENV === 'test') {
  db = new Datastore({ inMemoryOnly: true, autoload: true });
} else {
  db = new Datastore({ filename: './.data/db/pushes.db', autoload: true });
}
try {
  db.ensureIndex({ fieldName: 'id', unique: true });
} catch (error: unknown) {
  handleErrorAndLog(
    error,
    'Failed to build a unique index of push id values. Please check your database file for duplicate entries or delete the duplicate through the UI and restart. ',
  );
}
db.setAutocompactionInterval(COMPACTION_INTERVAL);

let activityIndex: RepoActivityIndex | undefined;
let activityIndexLoad: Promise<RepoActivityIndex> | undefined;

export const getRepoPushRollupsByCanonicalUrl =
  async (): Promise<RepoPushRollupsByCanonicalUrl> => {
    if (!activityIndexLoad) {
      activityIndexLoad = new Promise<RepoActivityIndex>((resolve, reject) => {
        db.find({}, pushActivityProjection, (err, docs: PushActivityRow[]) => {
          if (err) {
            reject(err);
            return;
          }
          activityIndex = new RepoActivityIndex();
          for (const doc of docs) activityIndex.set(doc.id, pushActivity(doc));
          resolve(activityIndex);
        });
      }).catch((error: unknown) => {
        activityIndexLoad = undefined;
        throw error;
      });
    }
    return (await activityIndexLoad).snapshot();
  };

export const rebuildRepoPushRollups = async (): Promise<RepoPushRollupsByCanonicalUrl> => {
  await activityIndexLoad;
  activityIndexLoad = undefined;
  return getRepoPushRollupsByCanonicalUrl();
};

const defaultPushQuery: Partial<PushQuery> = {
  error: false,
  blocked: true,
  allowPush: false,
  authorised: false,
  type: 'push',
};

const findPushList = (filter: Record<string, unknown>, page?: PushPage): Promise<Action[]> => {
  const { limit, skip } = resolvePushPage(page);
  return new Promise((resolve, reject) => {
    let cursor = db.find(filter).projection(pushListProjection).sort(pushListSort).skip(skip);
    if (limit !== undefined) cursor = cursor.limit(limit);
    cursor.exec((err, docs) => {
      // ignore for code coverage as neDB rarely returns errors even for an invalid query
      /* istanbul ignore if */
      if (err) {
        reject(err);
      } else {
        resolve(
          _.chain(docs)
            .map((x) => toClass(x, Action.prototype))
            .value(),
        );
      }
    });
  });
};

// NeDB has no $eq; pickPushFilter already limits values to plain scalars, which NeDB matches by equality.
export const getPushes = (query: Partial<PushQuery>, page?: PushPage): Promise<Action[]> =>
  findPushList(pickPushFilter(query ?? defaultPushQuery), page);

export const getPushesForUserProfile = (
  emailVariants: string[],
  profileUsername: string,
  page?: PushPage,
): Promise<Action[]> =>
  findPushList(buildUserProfilePushFilter(emailVariants, profileUsername), page);

export const getPush = async (id: string): Promise<Action | null> => {
  return new Promise<Action | null>((resolve, reject) => {
    db.findOne({ id: id }, (err, doc) => {
      // ignore for code coverage as neDB rarely returns errors even for an invalid query
      /* istanbul ignore if */
      if (err) {
        reject(err);
      } else {
        if (!doc) {
          resolve(null);
        } else {
          resolve(restorePush(doc));
        }
      }
    });
  });
};

export const deletePush = async (id: string): Promise<void> => {
  return new Promise<void>((resolve, reject) => {
    db.remove({ id }, (err) => {
      // ignore for code coverage as neDB rarely returns errors even for an invalid query
      /* istanbul ignore if */
      if (err) {
        reject(err);
      } else {
        activityIndex?.set(id, null);
        resolve();
      }
    });
  });
};

export const writeAudit = async (action: Action): Promise<void> => {
  return new Promise((resolve, reject) => {
    const contribution = pushActivity(action);
    const options = { multi: false, upsert: true };
    db.update({ id: action.id }, compactPush(action), options, (err) => {
      // ignore for code coverage as neDB rarely returns errors even for an invalid query
      /* istanbul ignore if */
      if (err) {
        reject(err);
      } else {
        activityIndex?.set(action.id, contribution);
        resolve();
      }
    });
  });
};

// NeDB runs in this process, so serialising decisions per push id makes the
// read-check-write below atomic with respect to other review decisions.
const decisionLocks = new Map<string, Promise<void>>();

const withDecisionLock = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
  const previous = decisionLocks.get(id) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  decisionLocks.set(id, tail);
  try {
    return await run;
  } finally {
    if (decisionLocks.get(id) === tail) decisionLocks.delete(id);
  }
};

const decidePendingPush = (
  id: string,
  mutate: (action: Action) => void,
  options?: PendingOptions,
): Promise<void> =>
  withDecisionLock(id, async () => {
    const action = await getPush(id);
    if (!action) {
      throw new Error(`push ${id} not found`);
    }
    if (!isPushPending(action, options)) {
      throw new PushNotPendingError(id);
    }
    mutate(action);
    await writeAudit(action);
  });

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
  return { message: `cancel ${id}` };
};
