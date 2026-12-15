/** All requests of the web app to the admin API go through here. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { ...(init.body !== undefined && { 'content-type': 'application/json' }), ...init.headers },
  });
  const body = (await res.json().catch(() => undefined)) as { error?: string; message?: string } | undefined;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? 'error', body?.message ?? res.statusText);
  return body as T;
}
