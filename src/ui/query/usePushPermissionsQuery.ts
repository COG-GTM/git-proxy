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

import { useQuery } from '@tanstack/react-query';
import { getPushPermissions } from '../services/git-push';
import { pushQueryKeys } from './pushQueryKeys';

type PushPermissions = { canCancel: boolean; canApproveReject: boolean };

const DEFAULT_PERMISSIONS: PushPermissions = { canCancel: true, canApproveReject: true };

export const pushPermissionsQueryOptions = (id: string | undefined) => ({
  queryKey: pushQueryKeys.permissions(id ?? ''),
  queryFn: async () => {
    const result = await getPushPermissions(id!);
    if (result.success && result.data) {
      return result.data;
    }
    return DEFAULT_PERMISSIONS;
  },
  enabled: Boolean(id),
  // a placeholder, not cached data: the permissions are always fetched
  placeholderData: DEFAULT_PERMISSIONS,
  // access can change between visits, so a cached decision is never reused as fresh
  staleTime: 0,
});

export function usePushPermissionsQuery(id: string | undefined) {
  return useQuery<PushPermissions>(pushPermissionsQueryOptions(id));
}
