import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminDto, AuthStatus, ChangePasswordInput, LoginInput, SetupInput } from '@sync-link/protocol';
import { api, ApiError } from './api';

export const meKey = ['me'] as const;
const statusKey = ['auth-status'] as const;

/** The signed-in admin, or null when signed out. */
export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async () => {
      try {
        return await api<AdminDto>('/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
  });
}

export function useAuthStatus() {
  return useQuery({ queryKey: statusKey, queryFn: () => api<AuthStatus>('/auth/status') });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: LoginInput) => api<AdminDto>('/auth/login', 'POST', input),
    onSuccess: (admin) => qc.setQueryData(meKey, admin),
  });
}

export function useSetup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetupInput) => api<AdminDto>('/auth/setup', 'POST', input),
    onSuccess: (admin) => {
      qc.setQueryData(meKey, admin);
      qc.setQueryData<AuthStatus>(statusKey, { needsSetup: false });
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>('/auth/logout', 'POST'),
    onSettled: () => {
      // Nothing of the signed-in admin's data may stay in the cache.
      qc.clear();
      qc.setQueryData(meKey, null);
    },
  });
}

export function useChangePassword() {
  return useMutation({ mutationFn: (input: ChangePasswordInput) => api<void>('/auth/password', 'POST', input) });
}
