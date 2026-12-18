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

import type { Migration } from './index';
import { getErrorMessage } from '../../utils/errors';

const PAGE_SIZE = 500;

/**
 * List queries return `commitSummary` instead of `commitData`. Pushes stored before that
 * change have no summary, so this rewrites each one through `writeAudit`, which derives it
 * from the stored `commitData`. Nothing else on the record changes and records that already
 * carry a summary are skipped, so the migration is safe to re-run. A record that cannot be
 * rewritten is logged and skipped.
 */
export const pushCommitSummary: Migration = {
  id: '20261218-push-commit-summary',

  up: async (sink) => {
    for (let skip = 0; ; skip += PAGE_SIZE) {
      const page = await sink.getPushes({}, { limit: PAGE_SIZE, skip });
      for (const summary of page) {
        if (summary.commitSummary) continue;
        try {
          const push = await sink.getPush(summary.id);
          if (!push) continue;
          delete (push as typeof push & { _id?: unknown })._id;
          await sink.writeAudit(push);
        } catch (error: unknown) {
          // The summary is optional display data; one record that cannot take it must not
          // block startup. The dashboard falls back to no commit metadata for that row.
          console.warn(`pushCommitSummary: skipped ${summary.id}: ${getErrorMessage(error)}`);
        }
      }
      if (page.length < PAGE_SIZE) break;
    }
  },

  // The summary is derived data that earlier versions ignore, so there is nothing to undo.
  down: async () => {},
};
