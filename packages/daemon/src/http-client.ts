/**
 * Error raised for a non-2xx daemon-to-daemon response.
 *
 * The status alone used to be the whole message, so every remote refusal reached
 * the operator as `500 Internal Server Error` no matter what the other daemon
 * actually said. The body carries the reason; `status` is kept separately so
 * callers can classify (a 404 from a host that predates a route is not the same
 * as a 409 refusal) instead of matching on message text.
 */
export class RemoteHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: string;

  constructor(status: number, statusText: string, body: string) {
    super(remoteErrorMessage(status, statusText, body));
    this.name = "RemoteHttpError";
    this.status = status;
    this.statusText = statusText;
    this.body = body;
  }
}

function remoteErrorMessage(status: number, statusText: string, body: string) {
  const detail = remoteErrorDetail(body);
  const statusLine = `${status} ${statusText}`.trim();
  return detail ? `${statusLine}: ${detail}` : statusLine;
}

/** Prefer the daemon's own `{ error }` envelope, then any short text body. */
function remoteErrorDetail(body: string) {
  const trimmed = body.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    const message = parsed?.error ?? parsed?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Not JSON — fall through to the raw text.
  }
  // A body large enough to be a page rather than a message says nothing useful.
  return trimmed.length > 500 ? "" : trimmed;
}

async function readErrorBody(response: Response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

export async function fetchJson<T>(url: string, timeoutMs = 2_500, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new RemoteHttpError(response.status, response.statusText, await readErrorBody(response));
  }
  return (await response.json()) as T;
}

export async function fetchText(
  url: string,
  timeoutMs = 2_500,
  init?: RequestInit,
): Promise<string> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new RemoteHttpError(response.status, response.statusText, await readErrorBody(response));
  }
  return response.text();
}
