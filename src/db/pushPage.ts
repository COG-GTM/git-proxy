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

import type { PushPage } from './types';

export type ResolvedPushPage = {
  /** Undefined means unbounded (internal callers only). */
  limit?: number;
  skip: number;
};

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/**
 * Normalises a page window the same way for every sink, so fs, mongo and postgres return the
 * same rows for the same request: non-integer or non-positive values are ignored.
 * @param {PushPage} [page] requested window
 * @return {ResolvedPushPage} the window every backend applies
 */
export const resolvePushPage = (page?: PushPage): ResolvedPushPage => ({
  limit: positiveInteger(page?.limit),
  skip: positiveInteger(page?.skip) ?? 0,
});

/**
 * Newest-first ordering shared by all backends. `id` breaks timestamp ties so consecutive
 * pages neither repeat nor skip rows.
 */
export const pushListSort = { timestamp: -1, id: 1 } as const;
