import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".avif": "image/avif",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

function isLoopback(address: string | undefined) {
  return address === "::1" || /^(?:::ffff:)?127\./.test(address ?? "");
}

/** Only serve shipped files, on loopback. API misses never become HTML. */
export async function serveControlAsset(
  request: IncomingMessage,
  response: ServerResponse,
  directory = process.env.AGENT_CANVAS_CONTROL_DIR,
): Promise<boolean> {
  if (!directory || !isLoopback(request.socket.remoteAddress)) return false;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  let pathname: string;
  try {
    pathname = decodeURIComponent((request.url ?? "/").split("?")[0]);
  } catch {
    return false;
  }
  if (
    !pathname.startsWith("/") ||
    pathname.includes("\\") ||
    pathname.includes("\0") ||
    pathname.split("/").some((part) => part.startsWith(".")) ||
    /^\/(api|ws|health|mcp)(\/|$)/.test(pathname)
  )
    return false;
  const name =
    pathname.startsWith("/skills-manager/") && !extname(pathname)
      ? "skills-manager/index.html"
      : pathname === "/"
        ? "index.html"
        : pathname.slice(1);
  if (!contentTypes[extname(name)] || !existsSync(directory)) return false;
  const root = realpathSync(directory);
  let file: string;
  try {
    file = realpathSync(resolve(root, name));
  } catch {
    return false;
  }
  const within = relative(root, file);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
    return false;
  const stat = statSync(file);
  if (!stat.isFile()) return false;
  response.writeHead(200, {
    "content-type": contentTypes[extname(name)],
    "content-length": stat.size,
    "cache-control": name.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
  });
  if (request.method === "HEAD") response.end();
  else await pipeline(createReadStream(file), response);
  return true;
}
