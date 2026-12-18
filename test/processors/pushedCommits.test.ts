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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Request } from 'express';

import { Action, PushType, RequestType } from '../../src/proxy/actions';
import { EMPTY_COMMIT_HASH, EMPTY_TREE_HASH } from '../../src/proxy/constants';
import { exec as writePack } from '../../src/proxy/processors/push-action/writePack';
import { exec as getPushedCommits } from '../../src/proxy/processors/push-action/getPushedCommits';
import { exec as checkHiddenCommits } from '../../src/proxy/processors/push-action/checkHiddenCommits';
import { exec as getDiff } from '../../src/proxy/processors/push-action/getDiff';
import { exec as scanDiff } from '../../src/proxy/processors/push-action/scanDiff';
import { exec as checkEmptyBranch } from '../../src/proxy/processors/push-action/checkEmptyBranch';

const SECRET = 'HIDDEN_IN_HISTORY_7f3a';

vi.mock('../../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config')>();
  return {
    ...actual,
    getCommitConfig: () => ({
      ...actual.getCommitConfig(),
      diff: { block: { literals: [SECRET], patterns: [], providers: {} } },
    }),
  };
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'author@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

const git = (cwd: string, args: string[], input?: string | Buffer): Buffer => {
  const result = spawnSync('git', args, { cwd, input, env: gitEnv, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.toString()}`);
  }
  return result.stdout;
};
const gitText = (cwd: string, args: string[], input?: string) =>
  git(cwd, args, input).toString().trim();

const commitFile = (cwd: string, file: string, content: string, message: string): string => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', file]);
  git(cwd, ['commit', '-q', '-m', message]);
  return gitText(cwd, ['rev-parse', 'HEAD']);
};

const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;

/** Build a receive-pack request body updating `ref` from `oldOid` to `newOid` with `pack`. */
const receivePackBody = (oldOid: string, newOid: string, ref: string, pack: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from(pktLine(`${oldOid} ${newOid} ${ref}\0report-status\n`) + '0000'),
    pack,
  ]);

/** Pack as the git client would: objects reachable from `tip` but not from `exclude`. */
const thinPack = (cwd: string, tip: string, exclude: string[]): Buffer =>
  git(
    cwd,
    ['pack-objects', '--stdout', '--thin', '--revs', '--window=250', '--depth=50'],
    [tip, ...exclude.map((e) => `^${e}`)].join('\n') + '\n',
  );

describe('push contents derived from the repository', () => {
  let tmp: string;
  let upstream: string;
  let client: string;
  let proxyGitPath: string;
  let base: string;

  const makeAction = (oldOid: string, newOid: string, ref: string, body: Buffer): Action => {
    const action = new Action(
      `${oldOid}__${newOid}`,
      RequestType.PUSH,
      'POST',
      Date.now(),
      'https://github.com/org/repo.git',
    );
    action.proxyGitPath = proxyGitPath;
    action.repoName = 'repo.git';
    action.setCommit(oldOid, newOid);
    if (ref.startsWith('refs/tags/')) {
      action.actionType = PushType.TAG;
      action.tags = [ref];
    } else {
      action.actionType = PushType.BRANCH;
      action.branch = ref;
    }
    (action as unknown as { body: Buffer }).body = body;
    return action;
  };

  const runChain = async (action: Action, body: Buffer) => {
    const req = { body } as Request;
    await writePack(req, action);
    await getPushedCommits(req, action);
    await checkHiddenCommits(req, action);
    return action;
  };

  const stepError = (action: Action, name: string) =>
    action.steps.find((s) => s.stepName === name)?.errorMessage;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-proxy-pushed-'));
    upstream = path.join(tmp, 'upstream.git');
    client = path.join(tmp, 'client');
    proxyGitPath = path.join(tmp, 'proxy');
    fs.mkdirSync(proxyGitPath);

    git(tmp, ['init', '-q', '--bare', '-b', 'main', upstream]);
    git(tmp, ['clone', '-q', upstream, client]);
    git(client, ['checkout', '-q', '-b', 'main']);
    commitFile(client, 'README.md', 'hello\n', 'initial');
    base = commitFile(client, 'src/app.txt', 'v1\n', 'second');
    git(client, ['push', '-q', 'origin', 'main']);
    git(client, ['tag', '-a', 'v0', '-m', 'v0']);
    git(client, ['push', '-q', 'origin', 'v0']);

    // the proxy's cached clone (what pullRemote produces)
    git(proxyGitPath, ['clone', '-q', upstream, 'repo.git']);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('includes every commit of a new branch, including a merged side branch', async () => {
    git(client, ['checkout', '-q', '-b', 'feature']);
    const c1 = commitFile(client, 'src/a.txt', 'a\n', 'feature one');
    git(client, ['checkout', '-q', '-b', 'side', base]);
    const s1 = commitFile(client, 'src/side.txt', 'side\n', 'side one');
    git(client, ['checkout', '-q', 'feature']);
    git(client, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
    const merge = gitText(client, ['rev-parse', 'HEAD']);

    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      merge,
      'refs/heads/feature',
      thinPack(client, merge, [base]),
    );
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, merge, 'refs/heads/feature', body),
      body,
    );

    expect(action.error).toBe(false);
    expect(new Set(action.pushedCommits)).toEqual(new Set([merge, c1, s1]));
    expect(action.commitData?.map((c) => c.message).sort()).toEqual(
      ['feature one', 'merge side', 'side one'].sort(),
    );
    // the base of a new branch comes from the repository, not the pack order
    expect(action.commitFrom).toBe(base);
    expect(action.diffBase).toBe(base);
  });

  it('includes commits that the pack stores as deltas', async () => {
    git(client, ['checkout', '-q', '-b', 'deltas']);
    const longMessage = 'Long shared commit message body. '.repeat(40);
    let tip = base;
    for (let i = 0; i < 6; i++) {
      tip = commitFile(client, 'src/app.txt', `v${i + 2}\n`, `${longMessage}\n\nchange ${i}`);
    }
    const pack = thinPack(client, tip, [base]);

    const body = receivePackBody(base, tip, 'refs/heads/deltas', pack);
    const action = await runChain(makeAction(base, tip, 'refs/heads/deltas', body), body);

    expect(action.error).toBe(false);
    expect(action.pushedCommits).toHaveLength(6);
    expect(action.commitData).toHaveLength(6);
    // at least one pushed commit really is stored as a delta in the pack
    const packDir = path.join(proxyGitPath, 'repo.git', '.git', 'objects', 'pack');
    const deltaCommits = (action.newIdxFiles ?? []).flatMap((idx) =>
      gitText(packDir, ['verify-pack', '-v', idx])
        .split('\n')
        .map((line) => line.split(/\s+/))
        .filter(([, type, , , , depth]) => type === 'commit' && depth !== undefined),
    );
    expect(deltaCommits.length).toBeGreaterThan(0);
  });

  it('uses the empty tree as the diff base for a branch of root commits', async () => {
    git(client, ['checkout', '-q', '--orphan', 'orphan']);
    git(client, ['rm', '-q', '-rf', '.']);
    const root = commitFile(client, 'other.txt', 'other\n', 'orphan root');
    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      root,
      'refs/heads/orphan',
      thinPack(client, root, []),
    );
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, root, 'refs/heads/orphan', body),
      body,
    );

    expect(action.error).toBe(false);
    expect(action.pushedCommits).toEqual([root]);
    expect(action.diffBase).toBe(EMPTY_TREE_HASH);
  });

  it('rejects a pack carrying a blob no pushed commit references', async () => {
    git(client, ['checkout', '-q', '-b', 'extra-blob']);
    const tip = commitFile(client, 'src/b.txt', 'b\n', 'adds b');
    const hidden = gitText(client, ['hash-object', '-w', '--stdin'], `${SECRET}\n`);
    const ids = gitText(client, ['rev-list', '--objects', tip, '--not', base])
      .split('\n')
      .map((l) => l.split(' ')[0]);
    const pack = git(client, ['pack-objects', '--stdout'], [...ids, hidden].join('\n') + '\n');

    const body = receivePackBody(base, tip, 'refs/heads/extra-blob', pack);
    const action = await runChain(makeAction(base, tip, 'refs/heads/extra-blob', body), body);

    expect(action.error).toBe(true);
    expect(stepError(action, 'checkHiddenCommits')).toContain(hidden);
  });

  it('rejects a pack carrying a tree no pushed commit references', async () => {
    git(client, ['checkout', '-q', '-b', 'extra-tree']);
    const tip = commitFile(client, 'src/c.txt', 'c\n', 'adds c');
    const blob = gitText(client, ['hash-object', '-w', '--stdin'], 'tree content\n');
    const tree = gitText(client, ['mktree'], `100644 blob ${blob}\thidden.txt\n`);
    const ids = gitText(client, ['rev-list', '--objects', tip, '--not', base])
      .split('\n')
      .map((l) => l.split(' ')[0]);
    const pack = git(client, ['pack-objects', '--stdout'], [...ids, tree, blob].join('\n') + '\n');

    const body = receivePackBody(base, tip, 'refs/heads/extra-tree', pack);
    const action = await runChain(makeAction(base, tip, 'refs/heads/extra-tree', body), body);

    expect(action.error).toBe(true);
    expect(stepError(action, 'checkHiddenCommits')).toContain(tree);
    expect(stepError(action, 'checkHiddenCommits')).toContain(blob);
  });

  it('rejects a pack carrying an unreferenced commit', async () => {
    git(client, ['checkout', '-q', '-b', 'extra-commit']);
    const hidden = commitFile(client, 'src/h.txt', 'h\n', 'hidden');
    git(client, ['checkout', '-q', '-b', 'shown', base]);
    const tip = commitFile(client, 'src/s.txt', 's\n', 'shown');
    const ids = gitText(client, ['rev-list', '--objects', tip, hidden, '--not', base])
      .split('\n')
      .map((l) => l.split(' ')[0]);
    const pack = git(client, ['pack-objects', '--stdout'], ids.join('\n') + '\n');

    const body = receivePackBody(base, tip, 'refs/heads/shown', pack);
    const action = await runChain(makeAction(base, tip, 'refs/heads/shown', body), body);

    expect(action.error).toBe(true);
    expect(stepError(action, 'checkHiddenCommits')).toContain(hidden);
  });

  it('accepts a pack that resends commits already on another remote branch', async () => {
    git(client, ['checkout', '-q', '-b', 'side-upstream', base]);
    const sideOlder = commitFile(client, 'src/older.txt', 'older\n', 'side older');
    const sideOld = commitFile(client, 'src/side.txt', 'one\n', 'side one');
    commitFile(client, 'src/side.txt', 'two\n', 'side two');
    git(client, ['push', '-q', 'origin', 'side-upstream']);
    git(path.join(proxyGitPath, 'repo.git'), ['fetch', '-q', 'origin']);
    git(client, ['checkout', '-q', '-b', 'merge-old-side', base]);
    commitFile(client, 'src/m.txt', 'm\n', 'feature');
    git(client, ['merge', '-q', '--no-ff', '-m', 'merge old side', sideOld]);
    const tip = gitText(client, ['rev-parse', 'HEAD']);
    // a client that has not fetched the remote's newer side tip sends the old side commit
    const pack = thinPack(client, tip, [base]);

    const body = receivePackBody(EMPTY_COMMIT_HASH, tip, 'refs/heads/merge-old-side', pack);
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, tip, 'refs/heads/merge-old-side', body),
      body,
    );

    expect(stepError(action, 'checkHiddenCommits')).toBeFalsy();
    expect(action.error).toBeFalsy();
    expect(action.pushedCommits).not.toContain(sideOld);
    expect(action.pushedCommits).not.toContain(sideOlder);
  });

  it('accepts a thin-pack base object from a commit the pack builds on', async () => {
    git(client, ['checkout', '-q', '-b', 'side-moved', base]);
    const changed = commitFile(client, 'src/app.txt', 'v2\n', 'change app');
    const onSide = commitFile(client, 'src/other.txt', 'o\n', 'other');
    commitFile(client, 'src/other.txt', 'o2\n', 'newer');
    git(client, ['push', '-q', 'origin', 'side-moved']);
    git(path.join(proxyGitPath, 'repo.git'), ['fetch', '-q', 'origin']);
    git(client, ['checkout', '-q', '-b', 'from-old-side', onSide]);
    const tip = commitFile(client, 'src/n.txt', 'n\n', 'new work');
    // the client resends the side commits and the base blob a delta was made against
    const baseBlob = gitText(client, ['rev-parse', `${base}:src/app.txt`]);
    const ids = gitText(client, ['rev-list', '--objects', tip, '--not', base])
      .split('\n')
      .map((l) => l.split(' ')[0]);
    const pack = git(client, ['pack-objects', '--stdout'], [...ids, baseBlob].join('\n') + '\n');

    const body = receivePackBody(EMPTY_COMMIT_HASH, tip, 'refs/heads/from-old-side', pack);
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, tip, 'refs/heads/from-old-side', body),
      body,
    );

    expect(stepError(action, 'checkHiddenCommits')).toBeFalsy();
    expect(action.pushedCommits).toEqual([tip]);
    expect(action.pushedCommits).not.toContain(changed);
  });

  it('scans each pushed commit, not only the net diff', async () => {
    git(client, ['checkout', '-q', '-b', 'scrubbed']);
    commitFile(client, 'src/app.txt', `v1\n${SECRET}\n`, 'add secret');
    const tip = commitFile(client, 'src/app.txt', 'v1\n', 'remove secret');

    const body = receivePackBody(base, tip, 'refs/heads/scrubbed', thinPack(client, tip, [base]));
    const action = await runChain(makeAction(base, tip, 'refs/heads/scrubbed', body), body);
    const req = { body } as Request;
    await getDiff(req, action);
    expect(action.diff).toBe('');

    await scanDiff(req, action);

    expect(action.error).toBe(true);
    expect(stepError(action, 'scanDiff')).toContain(SECRET);
  });

  it('scans merge commits even when git is configured to hide merge diffs', async () => {
    git(client, ['checkout', '-q', '-b', 'merged']);
    commitFile(client, 'src/main.txt', 'main\n', 'main change');
    git(client, ['checkout', '-q', '-b', 'side-merge', base]);
    commitFile(client, 'src/side.txt', 'side\n', 'side change');
    git(client, ['checkout', '-q', 'merged']);
    git(client, ['merge', '-q', '--no-ff', '--no-commit', 'side-merge']);
    fs.writeFileSync(path.join(client, 'src/evil.txt'), `${SECRET}\n`);
    git(client, ['add', 'src/evil.txt']);
    git(client, ['commit', '-q', '-m', 'merge side']);
    git(client, ['rm', '-q', 'src/evil.txt']);
    git(client, ['commit', '-q', '-m', 'drop evil']);
    const tip = gitText(client, ['rev-parse', 'HEAD']);

    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      tip,
      'refs/heads/merged',
      thinPack(client, tip, [base]),
    );
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, tip, 'refs/heads/merged', body),
      body,
    );
    const req = { body } as Request;
    await getDiff(req, action);
    expect(action.diff).not.toContain(SECRET);

    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'log.diffMerges');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'off');
    try {
      await scanDiff(req, action);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(action.error).toBe(true);
    expect(stepError(action, 'scanDiff')).toContain(SECRET);
  });

  it('lets a new branch whose commits are all stored as deltas past the empty-branch check', async () => {
    git(client, ['checkout', '-q', '-b', 'all-deltas']);
    const longMessage = 'Long shared commit message body. '.repeat(40);
    let tip = base;
    for (let i = 0; i < 6; i++) {
      tip = commitFile(client, 'src/app.txt', `d${i}\n`, `${longMessage}\n\nchange ${i}`);
    }
    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      tip,
      'refs/heads/all-deltas',
      thinPack(client, tip, [base]),
    );
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, tip, 'refs/heads/all-deltas', body),
      body,
    );
    await checkEmptyBranch({ body } as Request, action);

    expect(action.error).toBe(false);
    expect(action.commitData).toHaveLength(6);
  });

  it('scans the commits a tag push introduces', async () => {
    git(client, ['checkout', '-q', '-b', 'tagged']);
    const tip = commitFile(
      client,
      'src/app.txt',
      `v1\n${SECRET}\n`,
      'secret only reachable by tag',
    );
    git(client, ['tag', '-a', 'v1', '-m', 'release v1']);
    const tag = gitText(client, ['rev-parse', 'v1']);

    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      tag,
      'refs/tags/v1',
      thinPack(client, tag, [base]),
    );
    const action = await runChain(makeAction(EMPTY_COMMIT_HASH, tag, 'refs/tags/v1', body), body);

    expect(action.error).toBe(false);
    expect(action.pushedCommits).toEqual([tip]);
    expect(action.commitData?.map((c) => c.sha)).toEqual([tip]);
    expect(action.tagData?.[0].tagName).toBe('v1');
    expect(action.diffBase).toBe(base);

    const req = { body } as Request;
    await getDiff(req, action);
    expect(action.diff).toContain(SECRET);
    await scanDiff(req, action);
    expect(action.error).toBe(true);
  });

  it('reads the annotation of every tag in a nested tag push', async () => {
    git(client, ['tag', '-a', 'inner', '-m', 'inner annotation', base]);
    const inner = gitText(client, ['rev-parse', 'inner']);
    git(client, ['tag', '-a', 'outer', '-m', 'outer annotation', inner]);
    const outer = gitText(client, ['rev-parse', 'outer']);
    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      outer,
      'refs/tags/outer',
      thinPack(client, outer, [base]),
    );
    const action = await runChain(
      makeAction(EMPTY_COMMIT_HASH, outer, 'refs/tags/outer', body),
      body,
    );

    expect(action.error).toBe(false);
    expect(action.tagData?.map((t) => [t.tagName, t.message.trim()])).toEqual([
      ['outer', 'outer annotation'],
      ['inner', 'inner annotation'],
    ]);
  });

  it('finds no new commits for a tag of a commit already on the remote', async () => {
    git(client, ['tag', '-a', 'v2', '-m', 'release v2', base]);
    const tag = gitText(client, ['rev-parse', 'v2']);
    const body = receivePackBody(
      EMPTY_COMMIT_HASH,
      tag,
      'refs/tags/v2',
      thinPack(client, tag, [base]),
    );
    const action = await runChain(makeAction(EMPTY_COMMIT_HASH, tag, 'refs/tags/v2', body), body);

    expect(action.error).toBe(false);
    expect(action.pushedCommits).toEqual([]);

    const req = { body } as Request;
    await getDiff(req, action);
    expect(action.diff).toBe('');
    await scanDiff(req, action);
    expect(action.error).toBe(false);
  });

  it('blocks the push when git cannot write the pack', async () => {
    git(client, ['checkout', '-q', '-b', 'corrupt']);
    const tip = commitFile(client, 'src/d.txt', 'd\n', 'adds d');
    const body = receivePackBody(base, tip, 'refs/heads/corrupt', Buffer.from('PACKgarbage'));
    const action = makeAction(base, tip, 'refs/heads/corrupt', body);
    const req = { body } as Request;
    await writePack(req, action);
    await getPushedCommits(req, action);

    expect(action.error).toBe(true);
    expect(stepError(action, 'getPushedCommits')).toBeDefined();
  });
});
