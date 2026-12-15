/** How the client reaches the server: HTTP by default; tests and special platforms bring their own. */
export interface Transport {
  /** A JSON request to the sync port. Rejects only when the server could not be reached. */
  request(method: 'GET' | 'POST', path: string, body: unknown, token: string | null): Promise<{ status: number; body: unknown }>;
}

/** `fetch` against the server's sync URL, e.g. `https://sync.example.com` (container port 3001). */
export function httpTransport(baseUrl: string, { timeoutMs = 60_000 }: { timeoutMs?: number } = {}): Transport {
  const base = baseUrl.replace(/\/+$/, '');
  return {
    async request(method, path, body, token) {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { error: 'bad_response', message: text.slice(0, 200) };
      }
      return { status: res.status, body: parsed };
    },
  };
}
