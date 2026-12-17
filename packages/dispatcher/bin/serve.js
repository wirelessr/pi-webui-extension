#!/usr/bin/env node
/**
 * Entry point of the pi-dispatcher daemon (pm2 app `pi-dispatcher`, `npm start`):
 * the 8729 server and, unless PI_DISPATCHER_SUPERVISE=0, the front supervisor,
 * which brings the front up on its own (it runs `dispatch.js init-front` when
 * the front is missing) and stops on SIGINT/SIGTERM.
 * It starts unconditionally: pm2's fork mode loads the script with a dynamic
 * import() and leaves process.argv[1] pointing at its own container, so an
 * "am I the main module" check would never listen there. The relative import
 * resolves against the real path (Node resolves a symlinked script to it).
 */

import { loadConfig } from "../src/config.js";
import { startDaemon } from "../src/server.js";

const config = loadConfig();
let supervisor = null;
startDaemon({ config }).then((d) => {
  supervisor = d.supervisor;
  const { port } = d.server.address();
  console.log(
    `[dispatcher] listening on http://${config.host}:${port} (hub ${config.hubUrl}, state ${config.dispatcherHome}, supervise ${supervisor ? "on" : "off"})`,
  );
});
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
])
  process.once(signal, () => {
    // Nothing is spawned after this; a running init-front child finishes alone.
    supervisor?.stop();
    process.exit(code);
  });
