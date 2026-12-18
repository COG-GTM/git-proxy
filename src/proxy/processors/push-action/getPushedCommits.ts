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
import { EMPTY_COMMIT_HASH, EMPTY_TREE_HASH } from '../../constants';
import { getErrorMessage } from '../../../utils/errors';
import { isValidGitObjectId, parseCommitContent, getTagData } from '../pre-processor/parsePush';
import { CommitContent } from '../types';
import { TagData } from '../../../types/models';
import { pushedRevisionArgs, readObjects, runGitSync } from './pushedCommits';

/**
 * Derive what the push introduces from the repository after writePack has
 * stored the pushed pack, instead of trusting the pack contents or their order.
 *
 * Sets:
 * - `pushedCommits`: every commit reachable from the pushed object that is not
 *   already on the remote (`git rev-list <new> --not --remotes --tags`),
 *   including merged side branches and commits stored as deltas
 * - `commitData` / `tagData`: parsed from those objects in the repository
 * - `diffBase`: the commit (or empty tree) the review diff is taken against.
 *   For an existing branch it is the previous tip; otherwise the parent of the
 *   oldest new commit on the first-parent line of the pushed tip.
 */
const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('getPushedCommits');
  try {
    if (!action.proxyGitPath || !action.repoName || !action.commitTo) {
      throw new Error('proxyGitPath, repoName and commitTo must be defined');
    }
    const repoPath = path.join(action.proxyGitPath, action.repoName);

    const ids = runGitSync(repoPath, ['rev-list', '--topo-order', ...pushedRevisionArgs(action)])
      .toString('utf8')
      .split('\n')
      .filter(Boolean);
    if (!ids.every(isValidGitObjectId)) {
      throw new Error('unexpected git rev-list output');
    }

    const commits = readObjects(repoPath, ids).map((object) => {
      if (object.type !== 'commit') {
        throw new Error(`object ${object.id} is not a commit`);
      }
      return { id: object.id, data: parseCommitContent(object.content) };
    });

    if (action.actionType === PushType.TAG) {
      const [tag] = readObjects(repoPath, [action.commitTo]);
      if (tag.type !== 'tag') {
        throw new Error(
          'Lightweight (non-annotated) tags are not supported. Please use "git tag -a" to create an annotated tag.',
        );
      }
      action.tagData = readTagChain(repoPath, tag.content);
    }

    action.pushedCommits = ids;
    action.commitData = commits.map((commit) => ({ ...commit.data, sha: commit.id }));
    action.diffBase = findDiffBase(repoPath, action, commits);

    if (
      action.actionType === PushType.BRANCH &&
      action.commitFrom === EMPTY_COMMIT_HASH &&
      action.diffBase !== EMPTY_TREE_HASH
    ) {
      action.commitFrom = action.diffBase;
    }

    step.log(`Pushed commits not yet on the remote: ${ids.length}`);
    step.log(`Diff base: ${action.diffBase}`);
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(`Unable to determine the pushed commits: ${msg}`);
  } finally {
    action.addStep(step);
  }
  return action;
};

const MAX_TAG_NESTING = 10;

/** The pushed tag and every tag it points to in turn, so each annotation is checked. */
const readTagChain = (repoPath: string, content: string): TagData[] => {
  const chain = [getTagData({ content } as CommitContent)];
  while (chain[chain.length - 1].type === 'tag') {
    const target = chain[chain.length - 1].object;
    if (chain.length > MAX_TAG_NESTING || !target || !isValidGitObjectId(target)) {
      throw new Error('unsupported nested tag');
    }
    const [inner] = readObjects(repoPath, [target]);
    if (inner.type !== 'tag') {
      throw new Error(`object ${target} is not a tag`);
    }
    chain.push(getTagData({ content: inner.content } as CommitContent));
  }
  return chain;
};

const findDiffBase = (
  repoPath: string,
  action: Action,
  commits: { id: string; data: { parent?: string } }[],
): string => {
  if (action.actionType === PushType.BRANCH && action.commitFrom !== EMPTY_COMMIT_HASH) {
    if (!action.commitFrom || !isValidGitObjectId(action.commitFrom)) {
      throw new Error('Invalid commit ID format.');
    }
    return action.commitFrom;
  }

  const tip = runGitSync(repoPath, ['rev-parse', '--verify', `${action.commitTo}^{commit}`])
    .toString('utf8')
    .trim();
  const parents = new Map(commits.map((commit) => [commit.id, commit.data.parent]));
  let current = tip;
  while (parents.has(current)) {
    const parent = parents.get(current);
    if (!parent || parent === EMPTY_COMMIT_HASH) {
      return EMPTY_TREE_HASH;
    }
    current = parent;
  }
  if (!isValidGitObjectId(current)) {
    throw new Error('unexpected git rev-parse output');
  }
  return current;
};

exec.displayName = 'getPushedCommits.exec';

export { exec };
