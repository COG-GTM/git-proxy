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

import request, { Response } from 'supertest';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as config from '../src/config';
import * as db from '../src/db';
import { Service } from '../src/service';
import { Proxy } from '../src/proxy';
import { Express } from 'express';
import { Action } from '../src/proxy/actions/Action';
import { EMPTY_COMMIT_HASH } from '../src/proxy/constants';

// dummy repo
const TEST_ORG = 'finos';
const TEST_REPO = 'test-push';
const TEST_URL = 'https://github.com/finos/test-push.git';
// approver user
const TEST_USERNAME_1 = 'push-test';
const TEST_EMAIL_1 = 'push-test@test.com';
const TEST_PASSWORD_1 = 'test1234';
// committer user
const TEST_USERNAME_2 = 'push-test-2';
const TEST_EMAIL_2 = 'push-test-2@test.com';
const TEST_PASSWORD_2 = 'test5678';
// unknown user
const TEST_USERNAME_3 = 'push-test-3';
const TEST_EMAIL_3 = 'push-test-3@test.com';

const TEST_PUSH: Action = new Action(
  '0000000000000000000000000000000000000000__1744380874110',
  'push',
  'get',
  1744380903338,
  TEST_URL,
);
TEST_PUSH.project = TEST_ORG;
TEST_PUSH.repoName = TEST_REPO + '.git';
TEST_PUSH.repo = TEST_ORG + '/' + TEST_REPO + '.git';
TEST_PUSH.user = TEST_USERNAME_2;
TEST_PUSH.userEmail = TEST_EMAIL_2;
TEST_PUSH.pusherVerified = true;
TEST_PUSH.blocked = true;
TEST_PUSH.blockedMessage =
  '\n\n\nGitProxy has received your push:\n\nhttp://localhost:8080/requests/0000000000000000000000000000000000000000__1744380874110\n\n\n';

describe('Push API', () => {
  let app: Express;
  let cookie: string | null = null;
  let testRepo: db.Repo;

  const setCookie = (res: Response) => {
    const cookies = res.headers['set-cookie'] ?? [];
    for (const x of cookies) {
      if (x.startsWith('connect')) {
        cookie = x.split(';')[0];
      }
    }
  };

  const login = async (username: string, password: string) => {
    const res = await request(app).post('/api/auth/login').send({ username, password });
    expect(res.status).toBe(200);
    setCookie(res);
  };

  const loginAsApprover = () => login(TEST_USERNAME_1, TEST_PASSWORD_1);
  const loginAsCommitter = () => login(TEST_USERNAME_2, TEST_PASSWORD_2);
  const loginAsAdmin = () => login('admin', 'admin');

  const logout = async () => {
    const res = await request(app).post('/api/auth/logout').set('Cookie', `${cookie}`);
    expect(res.status).toBe(200);
    cookie = null;
  };

  beforeAll(async () => {
    vi.spyOn(config, 'getUIPort').mockReturnValue(0);

    // remove existing repo and users if any
    const oldRepo = await db.getRepoByUrl(TEST_URL);
    if (oldRepo) {
      await db.deleteRepo(oldRepo._id!);
    }
    await db.deleteUser(TEST_USERNAME_1);
    await db.deleteUser(TEST_USERNAME_2);

    const proxy = new Proxy();
    app = await Service.start(proxy);
    await loginAsAdmin();

    // set up a repo, user and push to test against
    testRepo = await db.createRepo({
      project: TEST_ORG,
      name: TEST_REPO,
      url: TEST_URL,
    });

    // Create a new user for the approver
    await db.createUser(TEST_USERNAME_1, TEST_PASSWORD_1, TEST_EMAIL_1, false);
    await db.addUserCanAuthorise(testRepo._id!, TEST_USERNAME_1);

    // create a new user for the committer
    await db.createUser(TEST_USERNAME_2, TEST_PASSWORD_2, TEST_EMAIL_2, false);
    await db.addUserCanPush(testRepo._id!, TEST_USERNAME_2);

    // logout of admin account
    await logout();
  });

  afterAll(async () => {
    await db.deleteRepo(testRepo._id!);
    await db.deleteUser(TEST_USERNAME_1);
    await db.deleteUser(TEST_USERNAME_2);
    await db.deletePush(TEST_PUSH.id);

    vi.resetModules();
    await Service.httpServer.close();

    const res = await request(app).post('/api/auth/logout').set('Cookie', `${cookie}`);
    expect(res.status).toBe(200);
  });

  describe('test push API', () => {
    afterEach(async () => {
      await db.deletePush(TEST_PUSH.id);
      if (cookie) await logout();
    });

    it('should fetch a push by id', async () => {
      await db.writeAudit(TEST_PUSH);
      await loginAsApprover();
      const res = await request(app).get(`/api/v1/push/${TEST_PUSH.id}`).set('Cookie', `${cookie}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(TEST_PUSH);
    });

    it('should list audited pushes while ignoring $where and operator query parameters', async () => {
      await db.writeAudit(TEST_PUSH);
      await loginAsApprover();
      const getPushes = vi.spyOn(db, 'getPushes');

      const res = await request(app)
        .get('/api/v1/push')
        .set('Cookie', `${cookie}`)
        .query('$where=sleep(5000)||true&authorised[$ne]=x&_activity.deleted=true&error=false');

      expect(res.status).toBe(200);
      expect(res.body.map((p: Action) => p.id)).toContain(TEST_PUSH.id);
      expect(getPushes.mock.lastCall?.[0]).toEqual({ type: 'push', error: false });
      getPushes.mockRestore();
    });

    it('should still reject list filters that exclude the audited push', async () => {
      await db.writeAudit(TEST_PUSH);
      await loginAsApprover();

      const res = await request(app)
        .get('/api/v1/push')
        .set('Cookie', `${cookie}`)
        .query('$where=1&authorised=true');

      expect(res.status).toBe(200);
      expect(res.body.map((p: Action) => p.id)).not.toContain(TEST_PUSH.id);
    });

    it('should get 404 for unknown push', async () => {
      await loginAsApprover();
      const commitId = `${EMPTY_COMMIT_HASH}__79b4d8953cbc324bcc1eb53d6412ff89666c241f`;
      const res = await request(app).get(`/api/v1/push/${commitId}`).set('Cookie', `${cookie}`);
      expect(res.status).toBe(404);
    });

    it('should allow an authorizer to approve a push', async () => {
      await db.writeAudit(TEST_PUSH);
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json') // must use JSON format to send arrays
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: true,
              },
            ],
          },
        });
      expect(res.status).toBe(200);
    });

    it('should NOT allow approving a push recorded without a verified pusher', async () => {
      // a record from before this fix: user is the committer display name from the pushed objects
      const legacyPush = { ...TEST_PUSH, user: 'John Doe' } as Action;
      delete legacyPush.pusherVerified;
      await db.writeAudit(legacyPush);
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json')
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: true,
              },
            ],
          },
        });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('without a verified pusher identity');
      expect((await db.getPush(TEST_PUSH.id))?.authorised).toBeFalsy();
    });

    it('should NOT allow an authorizer to approve if attestation is incomplete', async () => {
      // make the approver also the committer
      const testPush = Object.assign({}, TEST_PUSH);
      testPush.user = TEST_USERNAME_1;
      testPush.userEmail = TEST_EMAIL_1;
      await db.writeAudit(testPush);
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json')
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: false,
              },
            ],
          },
        });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Attestation is not complete');
    });

    it('should allow approving a push from an unknown committer (only checks permission)', async () => {
      // Push from unknown user should be approvable if no four-eyes check needed
      const testPush = Object.assign({}, TEST_PUSH);
      testPush.user = TEST_USERNAME_3;
      testPush.userEmail = TEST_EMAIL_3;
      await db.writeAudit(testPush);
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json')
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: true,
              },
            ],
          },
        });
      expect(res.status).toBe(200);
    });
  });

  it('should NOT allow an authorizer to approve their own push', async () => {
    // make the approver also the committer
    const testPush = Object.assign({}, TEST_PUSH);
    testPush.user = TEST_USERNAME_1;
    testPush.userEmail = TEST_EMAIL_1;
    await db.writeAudit(testPush);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
      .set('Cookie', `${cookie}`)
      .set('Content-Type', 'application/json')
      .send({
        params: {
          attestation: [
            {
              label: 'I am happy for this to be pushed to the upstream repository',
              tooltip: {
                text: 'Are you happy for this contribution to be pushed upstream?',
                links: [],
              },
              checked: true,
            },
          ],
        },
      });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Cannot approve your own changes');
  });

  it('should NOT allow a non-authorizer to approve a push', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsCommitter();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
      .set('Cookie', `${cookie}`)
      .set('Content-Type', 'application/json')
      .send({
        params: {
          attestation: [
            {
              label: 'I am happy for this to be pushed to the upstream repository',
              tooltip: {
                text: 'Are you happy for this contribution to be pushed upstream?',
                links: [],
              },
              checked: true,
            },
          ],
        },
      });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Cannot approve your own changes');
  });

  it('should return 401 if not logged in when approving a push', async () => {
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
      .send({ reason: 'Testing approval' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Not logged in');
  });

  it('should allow an authorizer to reject a push', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'This contribution does not meet our standards' });
    expect(res.status).toBe(200);
  });

  it('should NOT allow an authorizer to reject a push without a reason', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Rejection reason is required');
  });

  it('should NOT allow an authorizer to reject a push with empty reason', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Rejection reason is required');
  });

  it('should NOT allow an authorizer to reject their own push', async () => {
    // make the approver also the committer
    const testPush = Object.assign({}, TEST_PUSH);
    testPush.user = TEST_USERNAME_1;
    testPush.userEmail = TEST_EMAIL_1;
    await db.writeAudit(testPush);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Cannot reject your own changes');
  });

  it('should throw 400 if rejecting a push with missing pusher', async () => {
    const testPush = { ...TEST_PUSH };
    testPush.user = '';
    await db.writeAudit(testPush as any);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Push request has no pusher recorded');
  });

  it('should allow rejecting a push from unknown committer', async () => {
    const testPush = { ...TEST_PUSH };
    testPush.user = 'unknown-user';
    testPush.userEmail = 'non-existent-email@test.com';
    await db.writeAudit(testPush as any);
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(200);
  });

  it('should NOT allow a non-authorizer to reject a push', async () => {
    const pushWithOtherUser = Object.assign({}, TEST_PUSH);
    pushWithOtherUser.user = TEST_USERNAME_1;
    pushWithOtherUser.userEmail = TEST_EMAIL_1;

    await db.writeAudit(pushWithOtherUser);
    await loginAsCommitter();
    const res = await request(app)
      .post(`/api/v1/push/${pushWithOtherUser.id}/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(
      'User push-test-2 is not authorised to reject changes on this project',
    );
  });

  it('should NOT allow a non-authorizer to approve a push', async () => {
    const pushWithOtherUser = { ...TEST_PUSH };
    pushWithOtherUser.user = TEST_USERNAME_1;
    pushWithOtherUser.userEmail = TEST_EMAIL_1;

    await db.writeAudit(pushWithOtherUser as any);
    await loginAsCommitter();
    const res = await request(app)
      .post(`/api/v1/push/${pushWithOtherUser.id}/authorise`)
      .set('Cookie', `${cookie}`)
      .send({
        params: {
          attestation: [
            {
              label: 'I am happy for this to be pushed to the upstream repository',
              tooltip: {
                text: 'Are you happy for this contribution to be pushed upstream?',
                links: [],
              },
              checked: true,
            },
          ],
        },
      });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(
      'User push-test-2 not authorised to approve pushes on this project',
    );
  });

  it("should return 404 if approving a push that doesn't exist", async () => {
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/non-existent-push/authorise`)
      .set('Cookie', `${cookie}`)
      .send({
        params: {
          attestation: [
            {
              label: 'I am happy for this to be pushed to the upstream repository',
              tooltip: {
                text: 'Are you happy for this contribution to be pushed upstream?',
                links: [],
              },
              checked: true,
            },
          ],
        },
      });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Push request not found');
  });

  it("should return 404 if rejecting a push that doesn't exist", async () => {
    await loginAsApprover();
    const res = await request(app)
      .post(`/api/v1/push/non-existent-push/reject`)
      .set('Cookie', `${cookie}`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Push request not found');
  });

  it('should return 401 if not logged in when rejecting a push', async () => {
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Not logged in');
  });

  it('should fetch all pushes', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsApprover();
    const res = await request(app).get('/api/v1/push').set('Cookie', `${cookie}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);

    const push = res.body.find((p: Action) => p.id === TEST_PUSH.id);
    expect(push).toBeDefined();

    expect(push).toMatchObject({
      id: TEST_PUSH.id,
      url: TEST_PUSH.url,
      user: TEST_PUSH.user,
      userEmail: TEST_PUSH.userEmail,
      pusherVerified: true,
    });
    expect(push).not.toHaveProperty('steps');
    expect(push).not.toHaveProperty('lastStep');
    expect(push.canceled).toBe(false);
  });

  it('should page push lists and return commit summaries instead of commit data', async () => {
    const second = Object.assign(new Action('', 'push', 'post', 1, TEST_URL), TEST_PUSH, {
      id: `${TEST_PUSH.id}-page-2`,
      timestamp: TEST_PUSH.timestamp - 1,
    });
    await db.writeAudit({
      ...TEST_PUSH,
      commitData: [
        {
          tree: 't',
          parent: 'p',
          author: 'Author',
          committer: 'Committer',
          authorEmail: 'a@example.com',
          committerEmail: 'c@example.com',
          commitTimestamp: '1',
          message: 'x'.repeat(100_000),
        },
      ],
    } as Action);
    await db.writeAudit(second);
    try {
      await loginAsApprover();
      const list = (query: Record<string, unknown>) =>
        request(app).get('/api/v1/push').set('Cookie', `${cookie}`).query(query);

      const first = await list({ limit: 1 });
      expect(first.status).toBe(200);
      expect(first.body).toHaveLength(1);
      const next = await list({ limit: 1, skip: 1 });
      expect(next.body).toHaveLength(1);
      expect(next.body[0].id).not.toBe(first.body[0].id);

      const all = await list({ limit: 'not-a-number', skip: -1 });
      expect(all.body.length).toBeLessThanOrEqual(config.getPushListDefaultPageSize());
      const push = all.body.find((p: Action) => p.id === TEST_PUSH.id);
      expect(push).not.toHaveProperty('commitData');
      expect(push.commitSummary).toMatchObject({ count: 1, head: { author: 'Author' } });
      expect(push.commitSummary.head.message.length).toBeLessThanOrEqual(1024);
    } finally {
      await db.deletePush(second.id);
    }
  });

  it('should NOT allow approving a recorded push attempt', async () => {
    const attempt = {
      ...TEST_PUSH,
      id: `attempt-${TEST_PUSH.id}`,
      attemptOf: TEST_PUSH.id,
      attemptReason: 'protected-record',
    } as Action;
    await db.writeAudit(attempt);
    try {
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${attempt.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json')
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: true,
              },
            ],
          },
        });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('recorded push attempt');
      expect((await db.getPush(attempt.id))?.authorised).toBeFalsy();
    } finally {
      await db.deletePush(attempt.id);
    }
  });

  it('should answer 409 for an unverified attempt record, which has no pusher', async () => {
    const attempt = {
      ...TEST_PUSH,
      id: `attempt-unverified-${TEST_PUSH.id}`,
      user: undefined,
      userEmail: undefined,
      pusherVerified: false,
      attemptOf: TEST_PUSH.id,
      attemptReason: 'unverified-pusher',
    } as unknown as Action;
    await db.writeAudit(attempt);
    try {
      await loginAsApprover();
      const rejected = await request(app)
        .post(`/api/v1/push/${attempt.id}/reject`)
        .set('Cookie', `${cookie}`)
        .send({ reason: 'not wanted' });
      expect(rejected.status).toBe(409);
      const approved = await request(app)
        .post(`/api/v1/push/${attempt.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .send({
          params: {
            attestation: [
              {
                label: 'I am happy for this to be pushed to the upstream repository',
                tooltip: {
                  text: 'Are you happy for this contribution to be pushed upstream?',
                  links: [],
                },
                checked: true,
              },
            ],
          },
        });
      expect(approved.status).toBe(409);
    } finally {
      await db.deletePush(attempt.id);
    }
  });

  it('should NOT allow rejecting or canceling a recorded push attempt', async () => {
    const attempt = {
      ...TEST_PUSH,
      id: `attempt-${TEST_PUSH.id}`,
      attemptOf: TEST_PUSH.id,
      attemptReason: 'protected-record',
    } as Action;
    await db.writeAudit(attempt);
    try {
      await loginAsApprover();
      const rejected = await request(app)
        .post(`/api/v1/push/${attempt.id}/reject`)
        .set('Cookie', `${cookie}`)
        .send({ reason: 'not wanted' });
      expect(rejected.status).toBe(409);
      expect(rejected.body.message).toContain('cannot be rejected');

      const canceled = await request(app)
        .post(`/api/v1/push/${attempt.id}/cancel`)
        .set('Cookie', `${cookie}`);
      expect(canceled.status).toBe(409);
      expect(canceled.body.message).toContain('cannot be canceled');

      const stored = await db.getPush(attempt.id);
      expect(stored?.rejected).toBeFalsy();
      expect(stored?.canceled).toBeFalsy();
    } finally {
      await db.deletePush(attempt.id);
    }
  });

  it('should admit filter options when fetching pushes', async () => {
    const testPush = { ...TEST_PUSH };
    testPush.error = true;
    testPush.blocked = true;
    await db.writeAudit(testPush as any);
    await loginAsApprover();

    // Search for the overridden push
    const res = await request(app).get('/api/v1/push').set('Cookie', `${cookie}`).query({
      limit: 1,
      skip: 0,
      error: true,
      blocked: true,
    });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);

    const push = res.body.find((p: Action) => p.id === TEST_PUSH.id);
    expect(push).toBeDefined();
    expect(push.error).toBe(true);
    expect(push.blocked).toBe(true);
  });

  it('should allow a committer to cancel a push', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsCommitter();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
      .set('Cookie', `${cookie}`);
    expect(res.status).toBe(200);

    const pushes = await request(app).get('/api/v1/push').set('Cookie', `${cookie}`);
    const push = pushes.body.find((p: Action) => p.id === TEST_PUSH.id);

    expect(push).toBeDefined();
    expect(push.canceled).toBe(true);
  });

  it('should allow an admin to cancel a push', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsAdmin();
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
      .set('Cookie', `${cookie}`);
    expect(res.status).toBe(200);
    expect((await db.getPush(TEST_PUSH.id))?.canceled).toBe(true);
  });

  it('should report whether the current user may cancel or review a push', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsCommitter();
    const own = await request(app)
      .get(`/api/v1/push/${TEST_PUSH.id}/permissions`)
      .set('Cookie', `${cookie}`);
    expect(own.status).toBe(200);
    expect(own.body).toEqual({ canCancel: true, canApproveReject: false });

    await loginAsApprover();
    const other = await request(app)
      .get(`/api/v1/push/${TEST_PUSH.id}/permissions`)
      .set('Cookie', `${cookie}`);
    expect(other.status).toBe(200);
    expect(other.body.canCancel).toBe(false);
    expect(other.body.canApproveReject).toBe(true);

    await db.writeAudit({ ...TEST_PUSH, user: undefined } as unknown as Action);
    const noPusher = await request(app)
      .get(`/api/v1/push/${TEST_PUSH.id}/permissions`)
      .set('Cookie', `${cookie}`);
    expect(noPusher.body.canApproveReject).toBe(false);
  });

  it('should return 409 when the push is decided while cancel permission is checked', async () => {
    await db.writeAudit(TEST_PUSH);
    await loginAsCommitter();
    const canUserCancelPush = db.canUserCancelPush;
    vi.spyOn(db, 'canUserCancelPush').mockImplementationOnce(async (id, user, isAdmin) => {
      const allowed = await canUserCancelPush(id, user, isAdmin);
      await db.cancel(id);
      return !allowed;
    });
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
      .set('Cookie', `${cookie}`);
    expect(res.status).toBe(409);
  });

  it('should not allow another contributor to cancel a push, even with push permission', async () => {
    await db.addUserCanPush(testRepo._id!, TEST_USERNAME_1);
    try {
      await db.writeAudit(TEST_PUSH);
      const before = await db.getPush(TEST_PUSH.id);
      await loginAsApprover();
      const res = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
        .set('Cookie', `${cookie}`);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe(
        `User ${TEST_USERNAME_1} not authorised to cancel push requests on this project`,
      );
      expect(await db.getPush(TEST_PUSH.id)).toEqual(before);
    } finally {
      await db.removeUserCanPush(testRepo._id!, TEST_USERNAME_1);
    }
  });

  describe('review decisions on pushes that are not pending', () => {
    const attestation = [
      {
        label: 'I am happy for this to be pushed to the upstream repository',
        tooltip: {
          text: 'Are you happy for this contribution to be pushed upstream?',
          links: [],
        },
        checked: true,
      },
    ];

    afterEach(async () => {
      await db.deletePush(TEST_PUSH.id);
      if (cookie) await logout();
    });

    it.each([
      ['auto-rejected', { autoRejected: true }],
      ['rejected', { rejected: true }],
      ['cancelled', { canceled: true }],
      ['approved', { authorised: true }],
      ['errored', { error: true }],
    ])('should return 409 for approve, reject and cancel on an %s push', async (_state, fields) => {
      await db.writeAudit({ ...TEST_PUSH, ...fields } as Action);
      const before = await db.getPush(TEST_PUSH.id);

      await loginAsApprover();
      const approve = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
        .set('Cookie', `${cookie}`)
        .set('content-type', 'application/json')
        .send({ params: { attestation } });
      expect(approve.status).toBe(409);
      expect(approve.body.message).toBe('Push request is not pending review');

      const reject = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
        .set('Cookie', `${cookie}`)
        .send({ reason: 'too late' });
      expect(reject.status).toBe(409);
      await logout();

      await loginAsCommitter();
      const cancel = await request(app)
        .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
        .set('Cookie', `${cookie}`);
      expect(cancel.status).toBe(409);

      // the record, including its audit trail, is untouched
      expect(await db.getPush(TEST_PUSH.id)).toEqual(before);
    });

    it('should return 409 when a concurrent decision wins the race', async () => {
      await db.writeAudit(TEST_PUSH);
      await loginAsApprover();
      const [approve, reject] = await Promise.all([
        request(app)
          .post(`/api/v1/push/${TEST_PUSH.id}/authorise`)
          .set('Cookie', `${cookie}`)
          .set('content-type', 'application/json')
          .send({ params: { attestation } }),
        request(app)
          .post(`/api/v1/push/${TEST_PUSH.id}/reject`)
          .set('Cookie', `${cookie}`)
          .send({ reason: 'racing' }),
      ]);

      expect([approve.status, reject.status].sort()).toEqual([200, 409]);
      const push = await db.getPush(TEST_PUSH.id);
      expect(Number(push?.authorised) + Number(push?.rejected)).toBe(1);
    });
  });

  it('should return 401 if not logged in when cancelling a push', async () => {
    const res = await request(app)
      .post(`/api/v1/push/${TEST_PUSH.id}/cancel`)
      .send({ reason: 'Testing rejection' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Not logged in');
  });
});
