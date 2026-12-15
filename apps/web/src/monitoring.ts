import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DashboardDto, PruneResult, SyncLogKind, SyncLogPage } from '@sync-link/protocol';
import { api } from './api';

export const useDashboard = () => useQuery({ queryKey: ['dashboard'], queryFn: () => api<DashboardDto>('/dashboard'), refetchInterval: 15_000 });

export interface SyncLogFilter {
  deviceId?: string;
  errors?: boolean;
  kind?: SyncLogKind;
}

/** Newest first, a page at a time ("Load more"). */
export function useSyncLog(filter: SyncLogFilter) {
  return useInfiniteQuery({
    queryKey: ['sync-log', filter],
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: '100' });
      if (filter.deviceId) q.set('deviceId', filter.deviceId);
      if (filter.errors) q.set('errors', 'true');
      if (filter.kind) q.set('kind', filter.kind);
      if (pageParam) q.set('before', String(pageParam));
      return api<SyncLogPage>(`/sync-log?${q}`);
    },
    initialPageParam: 0,
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: 15_000,
  });
}

/** Prunes recorded deletes now. */
export function usePrune() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<PruneResult>('/tracking/prune', 'POST'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['tracking'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });
}
