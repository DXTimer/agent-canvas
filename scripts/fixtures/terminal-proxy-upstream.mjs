import { createServer } from "node:http";
import { WebSocketServer } from "ws";

let reject = true;
const server = createServer((request, response) => {
  if (request.url === "/allow" && request.method === "POST") reject = false;
  response.end("healthy");
});
const terminals = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  if (reject) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 6\r\n\r\ndenied");
    return;
  }
  terminals.handleUpgrade(request, socket, head, (client) => {
    client.on("message", (data, binary) => client.send(data, { binary }));
    client.send("terminal ready\r\n");
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
