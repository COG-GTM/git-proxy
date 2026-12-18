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

import express, { Request, Response } from 'express';
import * as db from '../../db';
import { isAdminUser } from './utils';
import { PushQuery } from '../../db/types';
import { Action } from '../../proxy/actions';
import { AttestationConfig } from '../../config/generated/config';
import { getAttestationConfig } from '../../config';
import { AttestationAnswer, Rejection } from '../../proxy/processors/types';
import { resolvePushListPage } from './pushListPage';

interface AuthoriseRequest {
  params: {
    attestation: AttestationAnswer[];
  };
}

const router = express.Router();

router.get('/', async (req: Request, res: Response) => {
  const query: Partial<PushQuery> = {
    type: 'push',
  };

  for (const key in req.query) {
    if (!key) continue;
    if (key === 'limit' || key === 'skip') continue;

    const rawValue = req.query[key];
    let parsedValue: boolean | undefined;
    if (rawValue === 'false') parsedValue = false;
    if (rawValue === 'true') parsedValue = true;
    query[key] = parsedValue ?? rawValue?.toString();
  }

  res.send(await db.getPushes(query, resolvePushListPage(req.query)));
});

router.get('/:id', async (req: Request<{ id: string }>, res: Response) => {
  const id = req.params.id;
  const push = await db.getPush(id);
  if (push) {
    res.send(push);
  } else {
    res.status(404).send({
      message: 'not found',
    });
  }
});

router.get('/:id/permissions', async (req: Request<{ id: string }>, res: Response) => {
  if (!req.user) {
    res.status(401).send({ message: 'Not logged in' });
    return;
  }
  const id = req.params.id;
  const { username } = req.user as { username: string };
  const push = await db.getPush(id);
  if (!push) {
    res.status(404).send({ message: `Push request not found` });
    return;
  }
  const canCancel = await db.canUserCancelPush(id, username, isAdminUser(req.user));
  // approve and reject both refuse a push with no recorded pusher
  const canApproveReject =
    Boolean(push.user) &&
    db.isPushPending(push) &&
    !(await isOwnPush(push, username)) &&
    (await db.canUserApproveRejectPush(id, username));
  res.send({ canCancel, canApproveReject });
});

router.post('/:id/reject', async (req: Request<{ id: string }>, res: Response) => {
  if (!req.user) {
    res.status(401).send({
      message: 'Not logged in',
    });
    return;
  }

  const id = req.params.id;
  const { username } = req.user as { username: string };
  const { reason } = req.body;

  if (!reason || !reason.trim()) {
    res.status(400).send({
      message: 'Rejection reason is required',
    });
    return;
  }

  // Get the push request
  const push = await getValidPushOrRespond(id, res, 'rejected');
  if (!push) return;
  if (!isPendingOrRespond(push, res)) return;

  if (await isOwnPush(push, username)) {
    res.status(403).send({
      message: `Cannot reject your own changes`,
    });
    return;
  }

  const isAllowed = await db.canUserApproveRejectPush(id, username);

  if (isAllowed) {
    const reviewerList = await db.getUsers({ username });
    const reviewerEmail = reviewerList[0].email;

    if (!reviewerEmail) {
      res.status(404).send({
        message: `There was no registered email address for the reviewer: ${username}`,
      });
      return;
    }

    const rejection: Rejection = {
      reason,
      timestamp: new Date(),
      reviewer: {
        username,
        email: reviewerEmail,
      },
    };

    const result = await applyPendingDecision(res, () => db.reject(id, rejection));
    if (!result) return;
    console.log(
      `User ${username} rejected push request for ${id}${reason ? ` with reason: ${reason}` : ''}`,
    );
    res.send(result);
  } else {
    res.status(403).send({
      message: `User ${username} is not authorised to reject changes on this project`,
    });
  }
});

router.post(
  '/:id/authorise',
  async (req: Request<{ id: string }, unknown, AuthoriseRequest>, res: Response) => {
    if (!req.user) {
      res.status(401).send({
        message: 'Not logged in',
      });
      return;
    }

    const answers = req.body.params?.attestation;

    const attestationComplete = validateAttestation(answers, getAttestationConfig());

    if (!attestationComplete) {
      res.status(400).send({
        message: 'Attestation is not complete',
      });
      return;
    }

    const id = req.params.id;

    const { username } = req.user as { username: string };

    const push = await getValidPushOrRespond(id, res, 'approved');
    if (!push) return;
    if (!isPendingOrRespond(push, res)) return;

    // A record written before pusher identity was verified carries whatever the
    // pushed objects said. The four-eyes check cannot be applied to it, so it
    // cannot be approved; a fresh push creates a verified record in its place.
    if (!push.pusherVerified) {
      res.status(409).send({
        message:
          'This push was recorded without a verified pusher identity and cannot be approved. ' +
          'Ask the pusher to push again.',
      });
      return;
    }

    if (await isOwnPush(push, username)) {
      res.status(403).send({
        message: `Cannot approve your own changes`,
      });
      return;
    }

    // If we are not the pusher, now check that we are allowed to authorise on this
    // repo
    const isAllowed = await db.canUserApproveRejectPush(id, username);
    if (isAllowed) {
      const reviewerList = await db.getUsers({ username });
      const reviewerEmail = reviewerList[0].email;

      if (!reviewerEmail) {
        res.status(404).send({
          message: `There was no registered email address for the reviewer: ${username}`,
        });
        return;
      }

      const attestation = {
        answers,
        timestamp: new Date(),
        reviewer: {
          username,
          email: reviewerEmail,
        },
      };
      const result = await applyPendingDecision(res, () => db.authorise(id, attestation));
      if (!result) return;
      console.log(`User ${username} approved push request for ${id}`);
      res.send(result);
    } else {
      res.status(403).send({
        message: `User ${username} not authorised to approve pushes on this project`,
      });
    }
  },
);

router.post('/:id/cancel', async (req: Request<{ id: string }>, res: Response) => {
  if (!req.user) {
    res.status(401).send({
      message: 'Not logged in',
    });
    return;
  }

  const id = req.params.id;
  const { username } = req.user as { username: string };

  const push = await db.getPush(id);
  if (!push) {
    res.status(404).send({ message: `Push request not found` });
    return;
  }
  if (push.attemptOf) {
    res.status(409).send({ message: attemptDecisionMessage('canceled') });
    return;
  }
  if (!isPendingOrRespond(push, res)) return;

  const isAllowed = await db.canUserCancelPush(id, username, isAdminUser(req.user));

  if (isAllowed) {
    const result = await applyPendingDecision(res, () => db.cancel(id));
    if (!result) return;
    console.log(`User ${username} canceled push request for ${id}`);
    res.send(result);
  } else {
    // a decision recorded since the check above is a conflict, not a permission failure
    const latest = await db.getPush(id);
    if (!latest || !isPendingOrRespond(latest, res)) {
      if (!latest) res.status(404).send({ message: `Push request not found` });
      return;
    }
    console.log(`User ${username} not authorised to cancel push request for ${id}`);
    res.status(403).send({
      message: `User ${username} not authorised to cancel push requests on this project`,
    });
  }
});

// Attempt records hold no commits to review and stand in for a push ID they were kept away
// from; no decision applies to them.
function attemptDecisionMessage(decision: 'approved' | 'rejected' | 'canceled'): string {
  return `This is a recorded push attempt, not a push awaiting review, and cannot be ${decision}.`;
}

async function getValidPushOrRespond(id: string, res: Response, decision: 'approved' | 'rejected') {
  console.log('getValidPushOrRespond', { id });
  const push = await db.getPush(id);

  if (!push) {
    res.status(404).send({ message: `Push request not found` });
    return null;
  }

  // Checked before the pusher: unverified attempt records carry no user.
  if (push.attemptOf) {
    res.status(409).send({ message: attemptDecisionMessage(decision) });
    return null;
  }

  if (!push.user) {
    res.status(400).send({ message: `Push request has no pusher recorded` });
    return null;
  }

  return push;
}

/**
 * Review decisions only apply to a push that is still awaiting review.
 * @param {Action} push the push being reviewed
 * @param {Response} res the response, sent a 409 when the push is not pending
 * @return {boolean} true when the push is pending
 */
function isPendingOrRespond(push: Action, res: Response): boolean {
  if (db.isPushPending(push)) return true;
  res.status(409).send({ message: 'Push request is not pending review' });
  return false;
}

/**
 * Run a review decision, which the database applies only to a pending push. A
 * push decided concurrently by someone else is reported as a 409.
 * @param {Response} res the response, sent a 409 when the push is no longer pending
 * @param {Function} decide the database decision to apply
 * @return {Promise<object | null>} the decision result, or null when a response was sent
 */
async function applyPendingDecision(
  res: Response,
  decide: () => Promise<{ message: string }>,
): Promise<{ message: string } | null> {
  try {
    return await decide();
  } catch (error: unknown) {
    if (error instanceof db.PushNotPendingError) {
      res.status(409).send({ message: 'Push request is not pending review' });
      return null;
    }
    throw error;
  }
}

/**
 * The pusher recorded on the action is the git-proxy user the push credential
 * resolved to, so the four-eyes check is a comparison of usernames. Admins are
 * exempt, as before.
 * @param {Action} push the held push
 * @param {string} reviewer username of the reviewer
 * @return {Promise<boolean>} true when the reviewer pushed it and is not an admin
 */
async function isOwnPush(push: Action, reviewer: string): Promise<boolean> {
  if (!push.user || push.user.toLowerCase() !== reviewer.toLowerCase()) return false;
  const user = await db.findUser(reviewer);
  return !user?.admin;
}

function validateAttestation(answers: AttestationAnswer[], config: AttestationConfig): boolean {
  const configQuestions = config.questions ?? [];

  if (answers.length !== configQuestions.length) {
    return false;
  }

  const configLabels = new Set(configQuestions.map((q) => q.label));

  return answers.every((answer) => configLabels.has(answer.label) && !!answer.checked);
}

export default router;
