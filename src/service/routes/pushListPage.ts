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
import { getPushListDefaultPageSize, getPushListMaxPageSize } from '../../config';
import { PushPage } from '../../db/types';

const parseNonNegativeInteger = (raw: unknown): number | undefined => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
};

/**
 * Resolves the `limit` and `skip` query parameters of a push list endpoint into a bounded
 * page. A missing or invalid `limit` uses `limits.pushListDefaultPageSize`; any `limit` is
 * capped at `limits.pushListMaxPageSize`, so no request can load an unbounded list.
 * @param {Request['query']} query the request query
 * @return {PushPage} page with a bounded limit and a non-negative skip
 */
export const resolvePushListPage = (query: Request['query']): PushPage => {
  const requested = parseNonNegativeInteger(query.limit);
  const limit =
    requested && requested > 0
      ? Math.min(requested, getPushListMaxPageSize())
      : getPushListDefaultPageSize();
  return { limit, skip: parseNonNegativeInteger(query.skip) ?? 0 };
};
