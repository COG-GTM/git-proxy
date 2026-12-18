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
import fs from 'fs';
import path from 'path';

import { Action, Step } from '../../actions';
import { getErrorMessage } from '../../../utils/errors';
import { runGitSync } from './pushedCommits';

const exec = async (req: Request, action: Action) => {
  const step = new Step('writePack');
  try {
    if (!action.proxyGitPath || !action.repoName) {
      throw new Error('proxyGitPath and repoName must be defined');
    }
    const repoPath = path.join(action.proxyGitPath, action.repoName);

    const packDir = path.join(repoPath, '.git', 'objects', 'pack');

    runGitSync(repoPath, ['config', 'receive.unpackLimit', '0']);
    const before = new Set(fs.readdirSync(packDir).filter((f) => f.endsWith('.idx')));
    // auto-maintenance can repack the received pack away before checkHiddenCommits reads it
    runGitSync(
      action.proxyGitPath,
      ['-c', 'receive.autogc=false', 'receive-pack', '--stateless-rpc', action.repoName],
      req.body,
    );
    const newIdxFiles = [
      ...new Set(fs.readdirSync(packDir).filter((f) => f.endsWith('.idx') && !before.has(f))),
    ];
    action.newIdxFiles = newIdxFiles;
    step.log(`new idx files: ${newIdxFiles}`);
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(msg);
  } finally {
    action.addStep(step);
  }
  return action;
};

exec.displayName = 'writePack.exec';

export { exec };
