import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateSyncUserInput,
  DeviceDto,
  SyncUserDto,
  UpdateDeviceInput,
  UpdateSyncUserInput,
  VariableDefinition,
} from '@sync-link/protocol';
import { api } from './api';

const keys = {
  users: ['users'] as const,
  user: (id: string) => ['users', id] as const,
  variables: ['variables'] as const,
  devices: ['devices'] as const,
};

export const useVariables = () => useQuery({ queryKey: keys.variables, queryFn: () => api<VariableDefinition[]>('/variables') });

export function useSaveVariables() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (list: VariableDefinition[]) => api<VariableDefinition[]>('/variables', 'PUT', list),
    onSuccess: (list) => {
      qc.setQueryData(keys.variables, list);
      // Values of removed variables are gone.
      void qc.invalidateQueries({ queryKey: keys.users });
    },
  });
}

export const useUsers = () => useQuery({ queryKey: keys.users, queryFn: () => api<SyncUserDto[]>('/users') });
export const useUser = (id: string) => useQuery({ queryKey: keys.user(id), queryFn: () => api<SyncUserDto>(`/users/${id}`) });

export function useCreateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSyncUserInput) => api<SyncUserDto>('/users', 'POST', input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.users }),
  });
}

export function useUpdateUser(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateSyncUserInput) => api<SyncUserDto>(`/users/${id}`, 'PATCH', input),
    onSuccess: (user) => {
      qc.setQueryData(keys.user(id), user);
      void qc.invalidateQueries({ queryKey: keys.users, exact: true });
      void qc.invalidateQueries({ queryKey: keys.devices });
    },
  });
}

export function useDeleteUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>(`/users/${id}`, 'DELETE'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.users });
      void qc.invalidateQueries({ queryKey: keys.devices });
    },
  });
}

/** All devices, or one user's. */
export const useDevices = (userId?: string) =>
  useQuery({
    queryKey: userId ? [...keys.devices, userId] : keys.devices,
    queryFn: () => api<DeviceDto[]>(userId ? `/users/${userId}/devices` : '/devices'),
    refetchInterval: 30_000,
  });

export function useUpdateDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: UpdateDeviceInput & { id: string }) => api<DeviceDto>(`/devices/${id}`, 'PATCH', input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.devices }),
  });
}

/** Revoke: the device must sign in again. */
export function useRevokeDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>(`/devices/${id}`, 'DELETE'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.devices });
      void qc.invalidateQueries({ queryKey: keys.users });
    },
  });
}
