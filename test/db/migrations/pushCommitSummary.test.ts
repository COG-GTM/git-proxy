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

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pushes from '../../../src/db/file/pushes';
import { pushCommitSummary } from '../../../src/db/migrations/pushCommitSummary';
import { Action, RequestType } from '../../../src/proxy/actions';
import type { Sink } from '../../../src/db/types';

const IDS = ['commit-summary-migration-1', 'commit-summary-migration-2'];
const commit = {
  tree: 't',
  parent: 'p',
  author: 'Author',
  committer: 'Committer',
  authorEmail: 'a@example.com',
  committerEmail: 'c@example.com',
  commitTimestamp: '1',
  message: 'm'.repeat(5000),
};

describe('pushCommitSummary migration', () => {
  afterEach(async () => {
    for (const id of IDS) await pushes.deletePush(id);
  });

  it('backfills commit summaries on pushes stored before them and is safe to re-run', async () => {
    const legacy = new Action(IDS[0], RequestType.PUSH, 'POST', 2, 'https://example.com/r.git');
    legacy.commitData = [commit, commit];
    legacy.authorised = true;
    // a record written by an earlier version: no commitSummary field
    await pushes.db.insertAsync(JSON.parse(JSON.stringify(legacy)));
    const current = new Action(IDS[1], RequestType.PUSH, 'POST', 1, 'https://example.com/r.git');
    await pushes.writeAudit(current);

    expect(
      (await pushes.getPushes({})).find((p) => p.id === IDS[0])?.commitSummary,
    ).toBeUndefined();

    const sink = pushes as unknown as Sink;
    await pushCommitSummary.up(sink);
    await pushCommitSummary.up(sink);

    const listed = (await pushes.getPushes({})).find((p) => p.id === IDS[0]);
    expect(listed?.commitSummary).toMatchObject({ count: 2, head: { author: 'Author' } });
    expect(listed?.commitSummary?.head?.message).toHaveLength(1024);
    const detail = await pushes.getPush(IDS[0]);
    expect(detail?.commitData).toHaveLength(2);
    expect(detail?.authorised).toBe(true);
    expect(await pushes.db.countAsync({ id: IDS[0] })).toBe(1);
  });

  it('skips a record that cannot be rewritten instead of failing startup', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }] as Action[];
    const written: string[] = [];
    const sink = {
      getPushes: async (_q: unknown, page?: { skip?: number }) => (page?.skip ? [] : rows),
      getPush: async (id: string) => ({ ...new Action(id, RequestType.PUSH, 'POST', 1, 'u') }),
      writeAudit: async (push: Action) => {
        if (push.id === 'a') throw new Error('document too large');
        written.push(push.id);
      },
    } as unknown as Sink;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(pushCommitSummary.up(sink)).resolves.toBeUndefined();
      expect(written).toEqual(['b']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped a'));
    } finally {
      warn.mockRestore();
    }
  });
});
