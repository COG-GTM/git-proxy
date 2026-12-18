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

import axios from 'axios';
import { getAxiosConfig } from './auth';
import { getApiV1BaseUrl } from './apiConfig';
import { Action, Step } from '../../proxy/actions';
import { PushActionView } from '../types';
import { ServiceResult, errorResult, successResult } from './errors';

const getPush = async (id: string): Promise<ServiceResult<PushActionView>> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = `${apiV1Base}/push/${id}`;

  try {
    const response = await axios<Action>(url, getAxiosConfig());
    const data: Action = response.data;
    // Pushes stored before `action.diff` existed only have the diff in the step.
    const diff = data.diff ?? data.steps?.find((s: Step) => s.stepName === 'diff')?.content;
    return successResult({ ...data, diff });
  } catch (error: unknown) {
    return errorResult(error, 'Failed to load push');
  }
};

export type GetPushesQuery = {
  blocked?: boolean;
  canceled?: boolean;
  authorised?: boolean;
  rejected?: boolean;
  error?: boolean;
  url?: string;
};

const getPushesDefaultFilters: Record<string, boolean> = {
  blocked: true,
  canceled: false,
  authorised: false,
  rejected: false,
};

/** Page size requested from push list endpoints; the server caps it at `limits.pushListMaxPageSize`. */
export const PUSH_LIST_PAGE_SIZE = 500;
/** Upper bound on pages read for one list, so a server that ignores `skip` cannot loop forever. */
const PUSH_LIST_MAX_PAGES = 1000;

/**
 * Reads a paginated push list endpoint page by page until a page brings no new rows. Rows
 * already seen (shifted by concurrent inserts) are dropped, so the result has no duplicates.
 * @param {URL} url endpoint URL including any filters
 * @return {Promise<PushActionView[]>} all rows, newest first
 */
const fetchAllPushPages = async (url: URL): Promise<PushActionView[]> => {
  const rows: PushActionView[] = [];
  const seen = new Set<string>();
  let skip = 0;
  for (let page = 0; page < PUSH_LIST_MAX_PAGES; page++) {
    url.searchParams.set('limit', String(PUSH_LIST_PAGE_SIZE));
    url.searchParams.set('skip', String(skip));
    const response = await axios<PushActionView[]>(url.toString(), getAxiosConfig());
    const batch = Array.isArray(response.data) ? response.data : [];
    const fresh = batch.filter((push) => !seen.has(push.id));
    if (fresh.length === 0) break;
    for (const push of fresh) {
      seen.add(push.id);
      rows.push(push);
    }
    skip += batch.length;
  }
  return rows;
};

const getUserActivity = async (username: string): Promise<ServiceResult<PushActionView[]>> => {
  const apiV1Base = await getApiV1BaseUrl();
  const path = `${apiV1Base}/user/${encodeURIComponent(username)}/activity`;
  try {
    return successResult(await fetchAllPushPages(new URL(path)));
  } catch (error: unknown) {
    return errorResult(error, 'Failed to load user activity');
  }
};

const getPushes = async (query?: GetPushesQuery): Promise<ServiceResult<PushActionView[]>> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = new URL(`${apiV1Base}/push`);

  const params = new URLSearchParams();
  if (query === undefined) {
    for (const [key, value] of Object.entries(getPushesDefaultFilters)) {
      params.set(key, String(value));
    }
  } else {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      params.set(key, typeof value === 'boolean' ? value.toString() : value);
    }
  }

  const qs = params.toString();
  if (qs) {
    url.search = qs;
  }

  try {
    return successResult(await fetchAllPushPages(url));
  } catch (error: unknown) {
    return errorResult(error, 'Failed to load pushes');
  }
};

const authorisePush = async (
  id: string,
  attestation: Array<{ label: string; checked: boolean }>,
): Promise<ServiceResult> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = `${apiV1Base}/push/${id}/authorise`;

  try {
    await axios.post(
      url,
      {
        params: {
          attestation,
        },
      },
      getAxiosConfig(),
    );
    return successResult();
  } catch (error: unknown) {
    return errorResult(error, 'Failed to approve push request');
  }
};

const rejectPush = async (id: string, reason?: string): Promise<ServiceResult> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = `${apiV1Base}/push/${id}/reject`;

  try {
    await axios.post(url, { reason }, getAxiosConfig());
    return successResult();
  } catch (error: unknown) {
    return errorResult(error, 'Failed to reject push request');
  }
};

const cancelPush = async (id: string): Promise<ServiceResult> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = `${apiV1Base}/push/${id}/cancel`;

  try {
    await axios.post(url, {}, getAxiosConfig());
    return successResult();
  } catch (error: unknown) {
    return errorResult(error, 'Failed to cancel push request');
  }
};

const getPushPermissions = async (
  id: string,
): Promise<ServiceResult<{ canCancel: boolean; canApproveReject: boolean }>> => {
  const apiV1Base = await getApiV1BaseUrl();
  const url = `${apiV1Base}/push/${id}/permissions`;
  try {
    const response = await axios<{ canCancel: boolean; canApproveReject: boolean }>(
      url,
      getAxiosConfig(),
    );
    return successResult(response.data);
  } catch (error: unknown) {
    return errorResult(error, 'Failed to load push permissions');
  }
};

export {
  getPush,
  getPushes,
  getPushPermissions,
  getUserActivity,
  authorisePush,
  rejectPush,
  cancelPush,
};
