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

import { Request } from 'express';

import { recordChainAudit } from '../../../db';
import { Action, RequestType } from '../../actions';

// Every non-pull chain run is audited, including failed and unauthenticated ones;
// recordChainAudit decides whether it is stored under its push ID or as an attempt record.
const exec = async (_req: Request, action: Action) => {
  if (action.type !== RequestType.PULL) {
    const record = await recordChainAudit(action);
    if (record !== action) {
      // The push ID holds no record of this run (or another pusher's), so automatic
      // decisions, which act on the push ID, must not run for it, and later consumers
      // (terminal events) must refer to the attempt record that was stored.
      action.id = record.id;
      action.autoApproved = false;
      action.autoRejected = false;
      if (record.attemptReason === 'protected-record' && !action.error) {
        action.error = true;
        action.errorMessage = record.errorMessage;
      }
    }
  }

  return action;
};

exec.displayName = 'audit.exec';

export { exec };
