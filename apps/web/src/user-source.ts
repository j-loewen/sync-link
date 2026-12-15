import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UserSourceConfig, UserSourceDto, UserSourceTest } from '@sync-link/protocol';
import { api } from './api';

const key = ['user-source'] as const;

export const useUserSource = () => useQuery({ queryKey: key, queryFn: () => api<UserSourceDto>('/user-source') });

/** Saving refreshes right away, so the users change too. */
export function useSaveUserSource() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (config: UserSourceConfig) => api<UserSourceDto>('/user-source', 'PUT', config),
    onSuccess: (dto) => {
      qc.setQueryData(key, dto);
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
}

export function useRefreshUserSource() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<UserSourceDto>('/user-source/refresh', 'POST'),
    onSuccess: (dto) => {
      qc.setQueryData(key, dto);
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
}

export const useTestUserSource = () => useMutation({ mutationFn: (query: string) => api<UserSourceTest>('/user-source/test', 'POST', { query }) });
