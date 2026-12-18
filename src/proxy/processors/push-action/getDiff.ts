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
import { simpleGit } from 'simple-git';

import { Action, PushType, Step } from '../../actions';
import { getErrorMessage } from '../../../utils/errors';

const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('diff');

  try {
    const path = `${action.proxyGitPath}/${action.repoName}`;

    if (!action.pushedCommits || !action.diffBase) {
      step.setError('Your push has been blocked because the pushed commits could not be read.');
      return action;
    }

    if (action.pushedCommits.length === 0) {
      if (action.actionType === PushType.TAG) {
        step.log('The tag introduces no new commits.');
        action.setDiff('');
        return action;
      }
      step.log('No commitData found');
      step.setError('Your push has been blocked because no commit data was found.');
      return action;
    }

    const git = simpleGit(path);
    step.log(`Executing "git diff ${action.diffBase} ${action.commitTo}" in ${path}`);
    const diff = await git.diff([`${action.diffBase}..${action.commitTo}`]);
    action.setDiff(diff);
    step.log(`Generated diff (${Buffer.byteLength(diff, 'utf8')} bytes)`);
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(msg);
  } finally {
    action.addStep(step);
  }
  return action;
};

exec.displayName = 'getDiff.exec';

export { exec };
