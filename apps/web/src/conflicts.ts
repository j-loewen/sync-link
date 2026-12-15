import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConflictDto, ResolveConflictInput } from '@sync-link/protocol';
import { api } from './api';

export const useConflicts = (state: 'open' | 'resolved') =>
  useQuery({ queryKey: ['conflicts', state], queryFn: () => api<ConflictDto[]>(`/conflicts?state=${state}`), refetchInterval: 30_000 });

/** For the badge in the navigation. */
export const useOpenConflictCount = () =>
  useQuery({ queryKey: ['conflicts', 'count'], queryFn: () => api<{ open: number }>('/conflicts/count'), refetchInterval: 60_000 });

export function useResolveConflict() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, use }: { id: string } & ResolveConflictInput) => api<ConflictDto>(`/conflicts/${id}/resolve`, 'POST', { use }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['conflicts'] }),
  });
}
