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

import path from 'path';
import { Request } from 'express';

import { Action, PushType, Step } from '../../actions';
import { getErrorMessage } from '../../../utils/errors';
import { isValidGitObjectId } from '../pre-processor/parsePush';
import { pushedRevisionArgs, runGitSync } from './pushedCommits';

const OBJECT_TYPES = new Set(['commit', 'tree', 'blob', 'tag']);
const MAX_LISTED_OBJECTS = 20;

const lines = (out: Buffer): string[] => out.toString('utf8').split('\n').filter(Boolean);

/**
 * Every object in the pushed pack must be part of what the push introduces, so
 * a reviewer sees everything that reaches the remote. Objects (commits, trees,
 * blobs and tags) that nothing in the pushed range references are rejected. The
 * only exceptions are objects the remote already has: those of the commits the
 * push builds on, which receive-pack appends to complete a thin pack, and commits
 * (with their trees and blobs) reachable from the remote's refs, which a client
 * resends when it does not know the remote's current tip.
 *
 * Any git failure blocks the push: a partial object listing cannot be trusted.
 */
const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('checkHiddenCommits');

  try {
    if (!action.proxyGitPath || !action.repoName) {
      throw new Error('proxyGitPath and repoName must be defined');
    }
    if (!action.commitFrom || !action.commitTo) {
      throw new Error('Both action.commitFrom and action.commitTo must be defined');
    }
    if (!action.pushedCommits) {
      throw new Error('The pushed commits have not been read from the repository');
    }
    const repoPath = path.join(action.proxyGitPath, action.repoName);

    if (action.actionType === PushType.TAG && !action.newIdxFiles?.length) {
      const packMeta = action.steps.find((s) => s.stepName === 'parsePackFile')?.content?.meta;
      const onlyTagObjects = packMeta?.entries === (action.tagData?.length ?? 0);
      if (!onlyTagObjects) {
        step.setError(
          'Unable to verify the pushed pack. Push the commits on a branch first, then push the tag.',
        );
        action.error = true;
        return action;
      }
    }

    const packPath = path.join('.git', 'objects', 'pack');
    const packObjects = new Map<string, string>();
    for (const idxFile of action.newIdxFiles ?? []) {
      for (const line of lines(
        runGitSync(repoPath, ['verify-pack', '-v', path.join(packPath, idxFile)]),
      )) {
        const [id, type] = line.split(/\s+/);
        if (OBJECT_TYPES.has(type) && isValidGitObjectId(id)) packObjects.set(id, type);
      }
    }
    step.log(`Total objects in the pack: ${packObjects.size}`);

    const introduced = new Set<string>();
    const edges: string[] = [];
    for (const line of lines(
      runGitSync(repoPath, [
        'rev-list',
        '--objects',
        '--objects-edge',
        ...pushedRevisionArgs(action),
      ]),
    )) {
      const id = line.split(' ')[0];
      if (id.startsWith('-')) edges.push(id.slice(1));
      else introduced.add(id);
    }
    step.log(`Total introduced objects: ${introduced.size}`);

    let unreferenced = [...packObjects.keys()].filter((id) => !introduced.has(id));
    if (unreferenced.length && edges.length) {
      const base = new Set(
        lines(
          runGitSync(
            repoPath,
            ['rev-list', '--objects', '--no-walk', '--stdin'],
            edges.join('\n') + '\n',
          ),
        ).map((line) => line.split(' ')[0]),
      );
      unreferenced = unreferenced.filter((id) => !base.has(id));
    }

    if (unreferenced.length) {
      const packCommits = [...packObjects]
        .filter(([, type]) => type === 'commit')
        .map(([id]) => id);
      // the commits the client built its pack on: a thin pack's delta bases come from their trees
      const clientBases = packCommits.length
        ? lines(
            runGitSync(
              repoPath,
              ['rev-list', '--no-walk=unsorted', '--parents', '--stdin'],
              packCommits.join('\n') + '\n',
            ),
          )
            .flatMap((line) => line.split(' ').slice(1))
            .filter((id) => !packObjects.has(id))
        : [];
      const candidates = [
        ...new Set([
          ...unreferenced.filter((id) => packObjects.get(id) === 'commit'),
          ...clientBases,
        ]),
      ];
      if (candidates.length) {
        const [, ...remoteRefs] = pushedRevisionArgs(action);
        const notOnRemote = new Set(
          lines(
            runGitSync(
              repoPath,
              ['rev-list', '--stdin', ...remoteRefs],
              candidates.join('\n') + '\n',
            ),
          ),
        );
        const onRemote = candidates.filter((id) => !notOnRemote.has(id));
        if (onRemote.length) {
          const known = new Set(
            lines(
              runGitSync(
                repoPath,
                ['rev-list', '--objects', '--no-walk', '--stdin'],
                onRemote.join('\n') + '\n',
              ),
            ).map((line) => line.split(' ')[0]),
          );
          unreferenced = unreferenced.filter((id) => !known.has(id));
        }
      }
    }

    if (unreferenced.length) {
      step.log(`Referenced objects: ${packObjects.size - unreferenced.length}`);
      step.log(`Unreferenced objects: ${unreferenced.length}`);
      const listed = unreferenced.slice(0, MAX_LISTED_OBJECTS).join(', ');
      const more = unreferenced.length > MAX_LISTED_OBJECTS ? ', ...' : '';
      step.setError(
        `Unreferenced objects in pack (${unreferenced.length}): ${listed}${more}.\n` +
          `This usually happens when a branch was made from a commit that hasn't been approved and pushed to the remote, ` +
          `or when the pack carries objects that the pushed commits do not reference.\n` +
          `Please rebase the branch and push again.`,
      );
      action.error = true;
      step.setContent(
        `Referenced: ${packObjects.size - unreferenced.length}, Unreferenced: ${unreferenced.length}`,
      );
    } else {
      step.log('All pack objects are referenced by the introduced range.');
      step.setContent(`All ${packObjects.size} pack objects are within the introduced objects.`);
    }
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(`Unable to verify the pushed objects: ${msg}`);
  } finally {
    action.addStep(step);
  }

  return action;
};

exec.displayName = 'checkHiddenCommits.exec';
export { exec };
