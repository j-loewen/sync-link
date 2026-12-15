import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateProfileInput, ProfileDto, ProfileSummaryDto, ProfileTable, ProfileValidation, SaveProfileInput } from '@sync-link/protocol';
import { api } from './api';

const keys = {
  list: ['profiles'] as const,
  one: (id: string) => ['profiles', id] as const,
};

export const useProfiles = () => useQuery({ queryKey: keys.list, queryFn: () => api<ProfileSummaryDto[]>('/profiles') });
export const useProfile = (id: string) => useQuery({ queryKey: keys.one(id), queryFn: () => api<ProfileDto>(`/profiles/${id}`) });

export function useCreateProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProfileInput) => api<ProfileDto>('/profiles', 'POST', input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.list }),
  });
}

export function useSaveProfile(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveProfileInput) => api<ProfileDto>(`/profiles/${id}`, 'PUT', input),
    onSuccess: (profile) => {
      qc.setQueryData(keys.one(id), profile);
      void qc.invalidateQueries({ queryKey: keys.list, exact: true });
    },
  });
}

export function useDeleteProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>(`/profiles/${id}`, 'DELETE'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.list });
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
}

export function useSetProfileUsers(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userIds: string[]) => api<ProfileDto>(`/profiles/${id}/users`, 'PUT', { userIds }),
    onSuccess: (profile) => {
      qc.setQueryData<ProfileDto>(keys.one(id), (cur) => (cur ? { ...cur, userIds: profile.userIds } : profile));
      void qc.invalidateQueries({ queryKey: keys.list, exact: true });
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
}

/** Issues of the tables as edited (also unsaved); pass debounced tables. */
export function useProfileValidation(tables: ProfileTable[]) {
  return useQuery({
    queryKey: ['profile-validation', tables],
    queryFn: () => api<ProfileValidation>('/profiles/validate', 'POST', { tables }),
    placeholderData: (previous) => previous,
    staleTime: 10_000,
  });
}
