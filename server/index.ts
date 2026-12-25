import { app } from "./app.js";
import { MODEL_CLIENT_TIMEOUT_MS } from "./timeouts.js";

const server = app.listen(
  Number(process.env.PORT ?? 4178),
  process.env.HOST ?? "127.0.0.1",
);
// Keep sockets open through long 60-minute reasoning calls without cutting off
// slow uploads or idle waiting periods between upstream SSE heartbeats.
server.requestTimeout = MODEL_CLIENT_TIMEOUT_MS;
server.headersTimeout = 60_000;
server.timeout = 0;
server.on("connection", (socket) => {
  socket.setKeepAlive(true, 30_000);
});
