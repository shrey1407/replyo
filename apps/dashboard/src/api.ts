/**
 * Talking to the dashboard API. Same origin (D-072): the session cookie goes along by itself,
 * and every change carries the session's CSRF token in a header (D-071).
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra facts the server added (e.g. the bot check's site key). */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let csrfToken: string | undefined;
let signedOutHandler: () => void = () => {};

export const setCsrfToken = (token: string | undefined) => {
  csrfToken = token;
};
/** Called when the server says the session is gone (expired, signed out elsewhere, removed). */
export const onSignedOut = (handler: () => void) => {
  signedOutHandler = handler;
};

interface Options {
  /** A file's bytes, sent as the body with its name in a header. */
  file?: File;
}

export async function api<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  options: Options = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  let payload: BodyInit | undefined;
  if (options.file) {
    payload = options.file;
    headers['content-type'] = 'application/octet-stream';
    headers['x-file-name'] = encodeURIComponent(options.file.name);
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'offline', "Couldn't reach Replyo. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
  } & Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/session/')) signedOutHandler();
    throw new ApiError(
      res.status,
      data.error ?? 'error',
      data.message ?? 'Something went wrong. Please try again.',
      data,
    );
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>('GET', path);
export const post = <T>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const put = <T>(path: string, body: unknown) => api<T>('PUT', path, body);
export const patch = <T>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const del = <T>(path: string) => api<T>('DELETE', path);
export const upload = <T>(path: string, file: File) => api<T>('POST', path, undefined, { file });

/**
 * A POST whose answer is a file to save (the account export): saved with the name the server
 * gives. A "no" (wrong password, not allowed) comes back as JSON, like any other answer.
 */
export async function postForDownload(path: string, body: unknown): Promise<string> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'offline', "Couldn't reach Replyo. Check your connection and try again.");
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (res.status === 401) signedOutHandler();
    throw new ApiError(
      res.status,
      data.error ?? 'error',
      data.message ?? 'Something went wrong. Please try again.',
      data,
    );
  }
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'download';
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    throw new ApiError(0, 'broken_download', 'The download stopped halfway. Please try again.');
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

/** The message to show for any failure. */
export const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : 'Something went wrong. Please try again.';
