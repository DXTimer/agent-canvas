import { createServer, type Server } from "node:http";
import { isIP, type Socket } from "node:net";

/** A second socket for signed fleet traffic; local administration stays on loopback. */
export function createTailnetFleetListener(
  daemon: Server,
  localBindHost: string,
  tailnetBindHost: string | undefined,
) {
  if (!tailnetBindHost) return undefined;
  if (localBindHost !== "127.0.0.1")
    throw new Error("A tailnet fleet listener requires the local daemon to bind to 127.0.0.1.");
  const version = isIP(tailnetBindHost);
  const secondOctet = Number(tailnetBindHost.split(".")[1]);
  const ipv4 =
    version === 4 && tailnetBindHost.startsWith("100.") && secondOctet >= 64 && secondOctet <= 127;
  const ipv6 = version === 6 && tailnetBindHost.toLowerCase().startsWith("fd7a:115c:a1e0:");
  if (!ipv4 && !ipv6)
    throw new Error("The fleet listener must bind to an explicit Tailscale IP address.");

  // Preserve the original request and socket. The existing daemon handlers must
  // authenticate non-local requests; this relay never supplies a browser principal
  // or creates a loopback proxy connection that could inherit local administrator access.
  const listener = createServer((request, response) => daemon.emit("request", request, response));
  listener.on("upgrade", (request, socket, head) => daemon.emit("upgrade", request, socket, head));
  listener.requestTimeout = daemon.requestTimeout;
  listener.headersTimeout = daemon.headersTimeout;
  listener.keepAliveTimeout = daemon.keepAliveTimeout;
  listener.maxHeadersCount = daemon.maxHeadersCount;
  const sockets = new Set<Socket>();
  listener.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  daemon.once("close", () => {
    listener.close();
    for (const socket of sockets) socket.destroy();
  });
  return listener;
}
