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

import { PushQuery, QueryValue, RepoQuery } from './types';

/** Fields `Sink.getRepos` filters on. Every other key is ignored by every backend. */
export const REPO_FILTER_FIELDS = ['name', 'url', 'project'] as const;

/** Fields `Sink.getPushes` filters on. Every other key is ignored by every backend. */
export const PUSH_FILTER_FIELDS = [
  'error',
  'blocked',
  'allowPush',
  'authorised',
  'canceled',
  'rejected',
  'type',
  'url',
] as const;

export type FilterScalar = string | boolean | number;

/**
 * Keeps only allowlisted fields whose values are plain scalars, so operator
 * keys (`$where`, `$or`), dotted paths and object values never reach a query
 * engine.
 */
export const pickFilterFields = <T extends Record<string, QueryValue>>(
  query: Partial<T> | undefined,
  fields: readonly string[],
): Partial<T> => {
  const filter: Record<string, FilterScalar> = {};
  if (!query) return filter as Partial<T>;
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(query, field)) continue;
    const value: unknown = query[field];
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
      filter[field] = value;
    }
  }
  return filter as Partial<T>;
};

/**
 * Builds a list filter from HTTP query parameters: allowlisted fields only,
 * single string values only, with `'true'`/`'false'` parsed to booleans.
 */
export const parseFilterQuery = <T extends Record<string, QueryValue>>(
  params: Record<string, unknown>,
  fields: readonly string[],
): Partial<T> => {
  const filter: Record<string, FilterScalar> = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(params, field)) continue;
    const value = params[field];
    if (typeof value !== 'string') continue;
    filter[field] = value === 'true' ? true : value === 'false' ? false : value;
  }
  return filter as Partial<T>;
};

/** Wraps each scalar in `$eq` so a value can never be interpreted as a query operator. */
export const toEqFilter = (
  filter: Record<string, QueryValue>,
): Record<string, { $eq: FilterScalar }> => {
  const eqFilter: Record<string, { $eq: FilterScalar }> = {};
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    eqFilter[field] = { $eq: value };
  }
  return eqFilter;
};

export const pickRepoFilter = (query?: Partial<RepoQuery>): Partial<RepoQuery> => {
  const filter = pickFilterFields<RepoQuery>(query, REPO_FILTER_FIELDS);
  // Repo names are stored lowercased, so match the name filter case-insensitively like getRepo
  if (typeof filter.name === 'string') filter.name = filter.name.toLowerCase();
  return filter;
};

export const pickPushFilter = (query?: Partial<PushQuery>): Partial<PushQuery> =>
  pickFilterFields<PushQuery>(query, PUSH_FILTER_FIELDS);
