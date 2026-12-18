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

import { spawn, spawnSync } from 'child_process';

import { Action, PushType } from '../../actions';
import { MEGABYTE } from '../../../constants';

/** Output larger than this is treated as a failure rather than silently truncated. */
export const GIT_OUTPUT_MAX_BUFFER = 256 * MEGABYTE;

const describeFailure = (
  args: readonly string[],
  status: number | null,
  signal: NodeJS.Signals | null,
  stderr: Buffer | string | null | undefined,
): string => {
  const detail = (stderr ?? '').toString().trim().slice(0, 500);
  const reason = signal ? `was terminated by ${signal}` : `exited with status ${status}`;
  return `git ${args[0]} ${reason}${detail ? `: ${detail}` : ''}`;
};

/**
 * Run git synchronously and return its stdout. Any spawn error (including
 * output exceeding the buffer), termination by a signal or non-zero exit
 * status throws, so callers never act on partial or missing output.
 * @param {string} cwd Working directory (the repository)
 * @param {string[]} args Arguments passed to git
 * @param {Buffer | string} [input] Data written to stdin
 * @return {Buffer} The complete stdout
 */
export const runGitSync = (
  cwd: string,
  args: readonly string[],
  input?: Buffer | string,
): Buffer => {
  const result = spawnSync('git', args, { cwd, input, maxBuffer: GIT_OUTPUT_MAX_BUFFER });
  if (result.error) {
    throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  }
  if (result.signal || result.status !== 0) {
    throw new Error(describeFailure(args, result.status, result.signal, result.stderr));
  }
  return result.stdout;
};

/**
 * Run git asynchronously and return its stdout, with the same failure
 * semantics as {@link runGitSync}.
 * @param {string} cwd Working directory (the repository)
 * @param {string[]} args Arguments passed to git
 * @param {string} [input] Data written to stdin
 * @return {Promise<string>} The complete stdout
 */
export const runGit = (cwd: string, args: readonly string[], input?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > GIT_OUTPUT_MAX_BUFFER) {
        child.kill();
        reject(new Error(`git ${args[0]} output exceeded ${GIT_OUTPUT_MAX_BUFFER} bytes`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(new Error(`git ${args[0]} failed: ${error.message}`)));
    child.on('close', (status, signal) => {
      if (signal || status !== 0) {
        reject(new Error(describeFailure(args, status, signal, Buffer.concat(stderr))));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });

/**
 * Revision arguments selecting exactly what a push introduces: everything
 * reachable from the pushed object that is not already reachable from the
 * remote's branches or tags. The ref being pushed is the only local ref that
 * receive-pack updated, so for a tag push that tag is excluded from `--tags`.
 * @param {Action} action The push
 * @return {string[]} Arguments for git rev-list / git log
 */
export const pushedRevisionArgs = (action: Action): string[] => {
  if (!action.commitTo) {
    throw new Error('action.commitTo must be defined');
  }
  const exclude: string[] = [];
  if (action.actionType === PushType.TAG) {
    const tag = action.tags?.[0];
    if (!tag) {
      throw new Error('tag push has no tag name');
    }
    exclude.push(`--exclude=${tag.replace(/^refs\/tags\//, '')}`);
  }
  return [action.commitTo, '--not', '--remotes', ...exclude, '--tags'];
};

/**
 * Read objects with `git cat-file --batch`.
 * @param {string} repoPath The repository
 * @param {string[]} ids Object ids to read
 * @return {Array<{ id: string; type: string; content: string }>} The objects, in order
 */
export const readObjects = (
  repoPath: string,
  ids: string[],
): { id: string; type: string; content: string }[] => {
  if (ids.length === 0) return [];
  const out = runGitSync(repoPath, ['cat-file', '--batch'], ids.join('\n') + '\n');
  const objects: { id: string; type: string; content: string }[] = [];
  let offset = 0;
  for (const id of ids) {
    const headerEnd = out.indexOf(0x0a, offset);
    if (headerEnd === -1) {
      throw new Error(`truncated cat-file output for ${id}`);
    }
    const [oid, type, size] = out.toString('utf8', offset, headerEnd).split(' ');
    if (oid !== id || type === undefined || size === undefined || type === 'missing') {
      throw new Error(`object ${id} is missing from the repository`);
    }
    const length = Number(size);
    const start = headerEnd + 1;
    if (!Number.isSafeInteger(length) || start + length > out.length) {
      throw new Error(`truncated cat-file output for ${id}`);
    }
    objects.push({ id, type, content: out.toString('utf8', start, start + length) });
    offset = start + length + 1;
  }
  return objects;
};
