// upload.frameos.net: files from a phone to a frame showing the Upload to
// frame scene (docs/upload-to-frame.md). One process, all in its memory.
import { readConfig } from "./env";
import { logInfo } from "./log";
import { createUploadServer } from "./server";

const config = readConfig();
const { server, relay } = createUploadServer(config);

server.listen(config.port, config.host, () => {
  logInfo("upload.started", {
    port: config.port,
    host: config.host,
    maxMemoryBytes: config.limits.maxMemoryBytes,
    maxFileBytes: config.limits.maxFileBytes,
  });
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    logInfo("upload.stopping", { sessions: relay.sessions.size, heldBytes: relay.heldBytes });
    server.close();
    // Keep-alive sockets and uploads under way would hold the close open.
    server.closeAllConnections();
    process.exit(0);
  });
}
