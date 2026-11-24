import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError, get, post, setCsrfToken } from './api';
import type { Me } from './types';

/** Who is signed in, their accounts, and the CSRF token for changes. */
export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        const me = await get<Me>('/api/me');
        setCsrfToken(me.csrfToken);
        return me;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
  });
}

/** What the server will allow; the buttons follow it, and the server checks again. */
export function useCan() {
  const { data } = useMe();
  return useCallback(
    (permission: string) => data?.account?.permissions.includes(permission) ?? false,
    [data],
  );
}

/** After sign-in, sign-out or switching account: start again from what the server says. */
export function useResetSession() {
  const queryClient = useQueryClient();
  return useCallback(
    (me: Me | null) => {
      setCsrfToken(me?.csrfToken);
      queryClient.clear();
      queryClient.setQueryData(['me'], me);
    },
    [queryClient],
  );
}

export async function signOut(): Promise<void> {
  try {
    await post('/api/session/sign-out');
  } finally {
    setCsrfToken(undefined);
  }
}
