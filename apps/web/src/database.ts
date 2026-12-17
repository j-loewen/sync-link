import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DatabaseStatus, DbSchema, SoftDeleteDto, SoftDeleteSetting } from '@sync-link/protocol';
import { api } from './api';

const statusKey = ['database', 'status'] as const;
const schemaKey = ['database', 'schema'] as const;
export const softDeleteKey = ['database', 'soft-delete'] as const;

export function useDatabaseStatus() {
  return useQuery({ queryKey: statusKey, queryFn: () => api<DatabaseStatus>('/database'), refetchInterval: 30_000 });
}

/** Loaded only while the database is connected. */
export function useDatabaseSchema(enabled: boolean) {
  return useQuery({ queryKey: schemaKey, queryFn: () => api<DbSchema>('/database/schema'), enabled, staleTime: 60_000 });
}

/** "Check connection": reconnects, then reloads the schema. */
export function useCheckDatabase() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<DatabaseStatus>('/database/check', 'POST'),
    onSuccess: (status) => {
      qc.setQueryData(statusKey, status);
      void qc.invalidateQueries({ queryKey: schemaKey });
    },
  });
}

/** How the database marks deleted rows, and the profiles to publish again after a change. */
export const useSoftDelete = () => useQuery({ queryKey: softDeleteKey, queryFn: () => api<SoftDeleteDto>('/database/soft-delete') });

export function useSaveSoftDelete() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (setting: SoftDeleteSetting) => api<SoftDeleteDto>('/database/soft-delete', 'PUT', setting),
    onSuccess: (result) => {
      qc.setQueryData(softDeleteKey, result);
      void qc.invalidateQueries({ queryKey: ['profile-validation'] });
    },
  });
}
