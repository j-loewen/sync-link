import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TableRefInput, TrackingOverview } from '@sync-link/protocol';
import { api } from './api';

const key = ['tracking'] as const;

/** Loaded only while the database is connected. */
export const useTracking = (enabled: boolean) => useQuery({ queryKey: key, queryFn: () => api<TrackingOverview>('/tracking'), enabled, refetchInterval: 30_000 });

function useTrackingMutation<I>(fn: (input: I) => Promise<TrackingOverview>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (overview) => {
      qc.setQueryData(key, overview);
      // Profiles warn about untracked tables.
      void qc.invalidateQueries({ queryKey: ['profile-validation'] });
    },
  });
}

/** Tracks tables, or repairs tracked ones. */
export const useInstallTracking = () => useTrackingMutation((tables: TableRefInput[]) => api<TrackingOverview>('/tracking/install', 'POST', { tables }));

export const useUninstallTracking = () =>
  useTrackingMutation(({ tables, force }: { tables: TableRefInput[]; force: boolean }) => api<TrackingOverview>('/tracking/uninstall', 'POST', { tables, force }));

export const useRemoveTracking = () => useTrackingMutation((force: boolean) => api<TrackingOverview>('/tracking/remove-all', 'POST', { force }));
