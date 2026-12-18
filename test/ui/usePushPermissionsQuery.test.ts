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
import { QueryObserver } from '@tanstack/react-query';
import { createAppQueryClient } from '../../src/ui/query/queryClient';
import { pushPermissionsQueryOptions } from '../../src/ui/query/usePushPermissionsQuery';

vi.mock('../../src/ui/services/git-push', () => ({
  getPushPermissions: vi.fn(),
}));

import { getPushPermissions } from '../../src/ui/services/git-push';
const getPushPermissionsMock = getPushPermissions as ReturnType<typeof vi.fn>;

describe('push permissions query', () => {
  it('fetches the permissions on first use instead of keeping the defaults', async () => {
    const denied = { canCancel: false, canApproveReject: false };
    getPushPermissionsMock.mockResolvedValue({ success: true, data: denied });
    const observer = new QueryObserver(createAppQueryClient(), pushPermissionsQueryOptions('p1'));

    const result = await new Promise((resolve) => {
      const unsubscribe = observer.subscribe((r) => {
        if (r.isSuccess && !r.isPlaceholderData) {
          unsubscribe();
          resolve(r.data);
        }
      });
    });

    expect(getPushPermissionsMock).toHaveBeenCalledWith('p1');
    expect(result).toEqual(denied);
  });

  it('never treats cached permissions as fresh', () => {
    expect(pushPermissionsQueryOptions('p1').staleTime).toBe(0);
  });
});
