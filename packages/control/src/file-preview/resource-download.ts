import { isResourceAddressedContentUrl } from "./resource-urls";

export async function fetchResourceDownload(
  href: string,
  origin: string,
  options: { signal?: AbortSignal; fetch?: typeof globalThis.fetch } = {},
) {
  const url = new URL(href, origin);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !isResourceAddressedContentUrl(url.pathname)
  )
    throw new Error("Downloads must use a resource in this workspace.");
  // WKWebView's native download handoff drops the browser-origin evidence.
  // Fetch inside the approved page first; never save an API error as a file.
  const response = await (options.fetch ?? globalThis.fetch)(url.href, {
    credentials: "same-origin",
    redirect: "error",
    signal: options.signal,
  });
  if (!response.ok || response.status === 206)
    throw new Error(`The file could not be downloaded (${response.status}). Try again.`);
  const blob = await response.blob();
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== blob.size)
    throw new Error("The download was incomplete. Try again.");
  // Download active content as a file rather than allowing document execution.
  return blob.slice(0, blob.size, "application/octet-stream");
}
