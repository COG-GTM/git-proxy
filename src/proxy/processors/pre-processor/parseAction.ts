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

import { Action, RequestType } from '../../actions';
import { processUrlPath } from '../../routes/helper';
import * as db from '../../../db';

const exec = async (req: Request) => {
  const id = Date.now();
  const timestamp = id;
  let type: RequestType = RequestType.DEFAULT;

  // Classify by the smart-HTTP endpoint the request targets, never by headers: a
  // receive-pack request is a push whatever its Content-Type claims, so it can only
  // ever run through the push chain.
  // see git http protocol docs: https://github.com/git/git/blob/master/Documentation/gitprotocol-http.adoc
  const pathBreakdown = processUrlPath(req.originalUrl);
  const gitPath = pathBreakdown?.gitPath?.split('?')[0];
  if (gitPath === '/git-receive-pack') {
    type = RequestType.PUSH;
  } else if (gitPath === '/git-upload-pack') {
    type = RequestType.PULL;
  }

  // Proxy URLs take the form https://<git proxy domain>:<port>/<proxied domain>/<repoPath>
  // e.g. https://git-proxy-instance.com:8443/github.com/finos/git-proxy.git
  // We'll receive /github.com/finos/git-proxy.git as the req.url / req.originalUrl
  // Add protocol (assume SSL) to reconstruct full URL - noting path will start with a /
  let url = 'https:/' + (pathBreakdown?.repoPath ?? 'NOT-FOUND');

  console.log(`Parse action calculated repo URL: ${url} for inbound URL path: ${req.originalUrl}`);

  if (!(await db.getRepoByUrl(url))) {
    // fallback for legacy proxy URLs
    // legacy git proxy paths took the form: https://<git proxy domain>:<port>/<repoPath>
    // by assuming the host was github.com
    url = 'https://github.com' + (pathBreakdown?.repoPath ?? 'NOT-FOUND');
    console.log(
      `Parse action fallback calculated repo URL: ${url} for inbound URL path: ${req.originalUrl}`,
    );
  }

  const action = new Action(id.toString(), type, req.method, timestamp, url);

  action.protocol = req.protocol === 'ssh' ? 'ssh' : 'https';

  return action;
};

exec.displayName = 'parseAction.exec';

export { exec };
