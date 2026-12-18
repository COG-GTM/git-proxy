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

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/config', () => ({
  getPushListDefaultPageSize: () => 100,
  getPushListMaxPageSize: () => 1000,
}));

const { resolvePushListPage } = await import('../../../src/service/routes/pushListPage');

describe('resolvePushListPage', () => {
  it('uses the default page size when no limit is given', () => {
    expect(resolvePushListPage({})).toEqual({ limit: 100, skip: 0 });
  });

  it('passes through a valid limit and skip', () => {
    expect(resolvePushListPage({ limit: '25', skip: '50' })).toEqual({ limit: 25, skip: 50 });
  });

  it('caps the limit at the maximum page size', () => {
    expect(resolvePushListPage({ limit: '1000000' })).toEqual({ limit: 1000, skip: 0 });
  });

  it.each([
    [{ limit: '0' }],
    [{ limit: '-5' }],
    [{ limit: '1.5' }],
    [{ limit: 'abc' }],
    [{ limit: ['10', '20'] }],
    [{ limit: '99999999999999999999' }],
  ])('rejects an invalid limit %j in favour of the default', (query) => {
    expect(resolvePushListPage(query as never).limit).toBe(100);
  });

  it('treats an invalid skip as zero', () => {
    expect(resolvePushListPage({ skip: '-1' }).skip).toBe(0);
    expect(resolvePushListPage({ skip: 'x' }).skip).toBe(0);
  });
});
