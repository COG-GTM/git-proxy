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

import { describe, it, beforeEach, expect, vi } from 'vitest';
import { exec as checkHidden } from '../src/proxy/processors/push-action/checkHiddenCommits';
import { Action, PushType, Step } from '../src/proxy/actions';
import { TagData } from '../src/types/models';
import { Request } from 'express';

const mockSpawnSync = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: mockSpawnSync };
});

const oid = (c: string) => c.repeat(40);
const OLD = oid('1');
const NEW = oid('a');
const TREE = oid('b');
const BLOB = oid('c');
const BASE_TREE = oid('d');
const BASE_BLOB = oid('e');
const HIDDEN = oid('f');
const TAG_OID = oid('9');

const ok = (stdout: string) => ({
  status: 0,
  signal: null,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(''),
});
const verifyPack = (entries: [string, string][]) =>
  ok(
    entries.map(([id, type], i) => `${id} ${type}   100 90 ${12 + i * 100}`).join('\n') +
      '\nnon delta: 3 objects\n.git/objects/pack/pack-test.pack: ok\n',
  );

describe('checkHiddenCommits.exec', () => {
  let action: Action;
  const req = { body: '' } as Request;
  const step = () => action.steps.find((s) => s.stepName === 'checkHiddenCommits');

  beforeEach(() => {
    vi.clearAllMocks();
    action = new Action('some-id', 'push', 'POST', Date.now(), 'repo.git');
    action.proxyGitPath = '/fake';
    action.repoName = 'repo.git';
    action.actionType = PushType.BRANCH;
    action.commitFrom = OLD;
    action.commitTo = NEW;
    action.pushedCommits = [NEW];
    action.newIdxFiles = ['pack-test.idx'];
  });

  it('passes when every pack object is introduced by the push', async () => {
    mockSpawnSync
      .mockReturnValueOnce(
        verifyPack([
          [NEW, 'commit'],
          [TREE, 'tree'],
          [BLOB, 'blob'],
        ]),
      )
      .mockReturnValueOnce(ok(`${NEW}\n${TREE} \n${BLOB} file.txt\n-${OLD}\n`));

    await checkHidden(req, action);

    expect(action.error).toBe(false);
    expect(step()?.logs).toContain('checkHiddenCommits - Total objects in the pack: 3');
    expect(step()?.logs).toContain(
      'checkHiddenCommits - All pack objects are referenced by the introduced range.',
    );
    expect(mockSpawnSync.mock.calls[1][1]).toEqual([
      'rev-list',
      '--objects',
      '--objects-edge',
      NEW,
      '--not',
      '--remotes',
      '--tags',
    ]);
  });

  it('accepts objects of the base commit appended to complete a thin pack', async () => {
    mockSpawnSync
      .mockReturnValueOnce(
        verifyPack([
          [NEW, 'commit'],
          [BASE_TREE, 'tree'],
          [BASE_BLOB, 'blob'],
        ]),
      )
      .mockReturnValueOnce(ok(`${NEW}\n-${OLD}\n`))
      .mockReturnValueOnce(ok(`${OLD}\n${BASE_TREE} \n${BASE_BLOB} base.txt\n`));

    await checkHidden(req, action);

    expect(action.error).toBe(false);
    expect(mockSpawnSync.mock.calls[2][1]).toEqual([
      'rev-list',
      '--objects',
      '--no-walk',
      '--stdin',
    ]);
    expect(mockSpawnSync.mock.calls[2][2].input).toBe(`${OLD}\n`);
  });

  it.each([
    ['blob', BLOB],
    ['tree', TREE],
    ['commit', HIDDEN],
  ])('blocks an unreferenced %s in the pack', async (type, id) => {
    mockSpawnSync
      .mockReturnValueOnce(
        verifyPack([
          [NEW, 'commit'],
          [id, type],
        ]),
      )
      .mockReturnValueOnce(ok(`${NEW}\n-${OLD}\n`))
      .mockReturnValueOnce(ok(`${OLD}\n${BASE_TREE} \n`))
      .mockReturnValueOnce(ok(type === 'commit' ? `${NEW} ${OLD}\n${id}\n` : `${NEW} ${OLD}\n`))
      .mockReturnValueOnce(ok(type === 'commit' ? `${id}\n${OLD}\n` : `${OLD}\n`));

    await checkHidden(req, action);

    expect(action.error).toBe(true);
    expect(step()?.errorMessage).toContain(`Unreferenced objects in pack (1): ${id}.`);
    expect(mockSpawnSync.mock.calls[3][1]).toEqual([
      'rev-list',
      '--no-walk=unsorted',
      '--parents',
      '--stdin',
    ]);
    expect(mockSpawnSync.mock.calls[4][1]).toEqual([
      'rev-list',
      '--stdin',
      '--not',
      '--remotes',
      '--tags',
    ]);
    expect(step()?.logs).toContain('checkHiddenCommits - Unreferenced objects: 1');
  });

  it.each([
    [
      'a spawn error',
      { error: new Error('spawnSync git ENOBUFS'), status: null, signal: 'SIGTERM' },
    ],
    [
      'a non-zero exit status',
      { status: 128, signal: null, stderr: Buffer.from('fatal: bad pack') },
    ],
    ['termination by a signal', { status: null, signal: 'SIGKILL', stderr: Buffer.from('') }],
  ])('blocks the push when verify-pack fails with %s', async (_name, result) => {
    mockSpawnSync.mockReturnValueOnce({
      stdout: Buffer.from(''),
      stderr: Buffer.from(''),
      ...result,
    });

    await checkHidden(req, action);

    expect(action.error).toBe(true);
    expect(step()?.errorMessage).toContain('Unable to verify the pushed objects');
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a spawn error',
      { error: new Error('spawnSync git ENOBUFS'), status: null, signal: 'SIGTERM' },
    ],
    ['a non-zero exit status', { status: 128, signal: null }],
    ['termination by a signal', { status: null, signal: 'SIGKILL' }],
  ])('blocks the push when rev-list fails with %s', async (_name, result) => {
    mockSpawnSync
      .mockReturnValueOnce(verifyPack([[NEW, 'commit']]))
      .mockReturnValueOnce({ stdout: Buffer.from(`${NEW}\n`), stderr: Buffer.from(''), ...result });

    await checkHidden(req, action);

    expect(action.error).toBe(true);
    expect(step()?.errorMessage).toContain('Unable to verify the pushed objects');
  });

  it('blocks the push when the pushed commits were never derived', async () => {
    action.pushedCommits = undefined;

    await checkHidden(req, action);

    expect(action.error).toBe(true);
    expect(step()?.errorMessage).toContain('have not been read from the repository');
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('throws if commitFrom or commitTo is missing', async () => {
    action.commitTo = undefined;

    await checkHidden(req, action);

    expect(action.error).toBe(true);
    expect(step()?.errorMessage).toContain(
      'Both action.commitFrom and action.commitTo must be defined',
    );
  });

  describe('tag pushes', () => {
    beforeEach(() => {
      action.actionType = PushType.TAG;
      action.tags = ['refs/tags/v1'];
      action.commitTo = TAG_OID;
      action.tagData = [{ object: NEW } as TagData];
    });

    it('excludes only the pushed tag from the remote tags', async () => {
      mockSpawnSync
        .mockReturnValueOnce(
          verifyPack([
            [TAG_OID, 'tag'],
            [NEW, 'commit'],
          ]),
        )
        .mockReturnValueOnce(ok(`${TAG_OID}\n${NEW}\n`));

      await checkHidden(req, action);

      expect(action.error).toBe(false);
      expect(mockSpawnSync.mock.calls[1][1]).toEqual([
        'rev-list',
        '--objects',
        '--objects-edge',
        TAG_OID,
        '--not',
        '--remotes',
        '--exclude=v1',
        '--tags',
      ]);
    });

    describe('when the pushed pack could not be indexed', () => {
      const addParsePackStep = (entries: number) => {
        const parseStep = new Step('parsePackFile');
        parseStep.content = { meta: { sig: 'PACK', version: 2, entries } };
        action.addStep(parseStep);
      };

      beforeEach(() => {
        action.newIdxFiles = [];
      });

      it('fails when the pack carries more than tag objects', async () => {
        addParsePackStep(4);

        await checkHidden(req, action);

        expect(step()?.errorMessage).toBe(
          'Unable to verify the pushed pack. Push the commits on a branch first, then push the tag.',
        );
        expect(action.error).toBe(true);
        expect(mockSpawnSync).not.toHaveBeenCalled();
      });

      it('fails when the pack metadata is unavailable', async () => {
        await checkHidden(req, action);

        expect(action.error).toBe(true);
        expect(mockSpawnSync).not.toHaveBeenCalled();
      });

      it('allows a pack holding only the tag object', async () => {
        addParsePackStep(1);
        mockSpawnSync.mockReturnValueOnce(ok(`${TAG_OID}\n-${NEW}\n`));

        await checkHidden(req, action);

        expect(step()?.logs).toContain('checkHiddenCommits - Total objects in the pack: 0');
        expect(action.error).toBe(false);
      });
    });
  });
});
