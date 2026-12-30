import { createRelayServer } from "./api/server.js";
import { closeRelayServer, resolveChatTimeouts } from "./api/chat-lifecycle.js";
import { createWorkBuddyRuntime } from "./adapters/workbuddy/backends.js";
import { loadStandaloneConfig } from "./config/env.js";
import { loadUserConfig } from "./config/store.js";
import { createFileSink, createUsageLedger } from "./observability/logger.js";

const userConfig = await loadUserConfig();
const config = loadStandaloneConfig(process.env, userConfig);
const runtime = createWorkBuddyRuntime(
  config.accounts,
  config.catalog,
  config.chinaApiKey ? { chinaApiKey: config.chinaApiKey } : {},
);
const logSink = createFileSink();
const ledgerSink = createUsageLedger();
const server = createRelayServer(config, {
  ...(logSink ? { logSink } : {}),
  ...(ledgerSink ? { ledgerSink } : {}),
  chatTimeouts: resolveChatTimeouts(),
  models: runtime.routes,
});

server.listen(config.port, config.host, () => {
  console.info(`Bitpirate Relay listening on http://${config.host}:${config.port} (${runtime.routes.length} routes)`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void closeRelayServer(server).catch(() => {
      console.error("Relay shutdown failed");
      process.exitCode = 1;
    });
  });
}
