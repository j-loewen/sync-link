import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateProfileInput,
  ImportProfilesInput,
  PreviewResult,
  PreviewTableInput,
  ProfileDto,
  ProfileExport,
  ProfileImportResult,
  ProfileSummaryDto,
  ProfileTable,
  ProfileValidation,
  ProfileVersionDto,
  ProfileVersionSummaryDto,
  PublishResult,
  SaveProfileInput,
} from '@sync-link/protocol';
import { api } from './api';
import { softDeleteKey, useSoftDelete } from './database';
import { downloadJson } from './lib/download';

const keys = {
  list: ['profiles'] as const,
  one: (id: string) => ['profiles', id] as const,
  versions: (id: string) => ['profiles', id, 'versions'] as const,
  version: (id: string, version: number) => ['profiles', id, 'versions', version] as const,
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

/** Downloads the saved drafts of one profile, or of all, as a file to import elsewhere. */
export const useExportProfiles = () =>
  useMutation({
    mutationFn: async (profile?: { id: string; name: string }) => {
      const file = await api<ProfileExport>(profile ? `/profiles/${profile.id}/export` : '/profiles/export');
      downloadJson(profile ? `sync-profile ${profile.name}` : 'sync-profiles', file);
    },
  });

/** Imports a file's profiles; with `dryRun` only says what is in it. */
export function useImportProfiles() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ImportProfilesInput) => api<ProfileImportResult>('/profiles/import', 'POST', input),
    onSuccess: (_, input) => {
      if (input.dryRun) return;
      // The editor starts from the cached profile: it must not see a replaced draft's old tables.
      qc.removeQueries({ queryKey: keys.list, predicate: (q) => q.queryKey.length > 1 });
      void qc.invalidateQueries({ queryKey: keys.list });
      void qc.invalidateQueries({ queryKey: ['variables'] });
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

/** What publishing the saved draft would do (issues, changes); asked afresh every time. */
export const usePublishCheck = (id: string, enabled: boolean) =>
  useQuery({
    queryKey: ['profiles', id, 'publish-check'],
    queryFn: () => api<PublishResult>(`/profiles/${id}/publish`, 'POST', { dryRun: true }),
    enabled,
    gcTime: 0,
    staleTime: 0,
  });

export function usePublishProfile(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<PublishResult>(`/profiles/${id}/publish`, 'POST', {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.one(id), exact: true });
      void qc.invalidateQueries({ queryKey: keys.versions(id) });
      void qc.invalidateQueries({ queryKey: keys.list, exact: true });
      void qc.invalidateQueries({ queryKey: softDeleteKey });
    },
  });
}

/** Whether a profile's published version treats deleted rows differently from what the settings say now. */
export function useOutdatedProfile(): (id: string) => boolean {
  const { data } = useSoftDelete();
  return (id) => data?.outdated.some((p) => p.id === id) ?? false;
}

export const useVersions = (id: string, enabled = true) =>
  useQuery({ queryKey: keys.versions(id), queryFn: () => api<ProfileVersionSummaryDto[]>(`/profiles/${id}/versions`), enabled });

export const useVersion = (id: string, version: number | null) =>
  useQuery({
    queryKey: keys.version(id, version ?? 0),
    queryFn: () => api<ProfileVersionDto>(`/profiles/${id}/versions/${version}`),
    enabled: version !== null,
    staleTime: Infinity, // versions never change
  });

export function useRestoreVersion(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (version: number) => api<ProfileDto>(`/profiles/${id}/versions/${version}/restore`, 'POST', {}),
    onSuccess: (profile) => {
      qc.setQueryData(keys.one(id), profile);
      void qc.invalidateQueries({ queryKey: keys.list, exact: true });
    },
  });
}

/** Rows a user would get of a table as edited; null input: nothing to ask. */
export const usePreview = (input: PreviewTableInput | null) =>
  useQuery({
    queryKey: ['profile-preview', input],
    queryFn: () => api<PreviewResult>('/profiles/preview', 'POST', input),
    enabled: input !== null,
    retry: false,
  });
