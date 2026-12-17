// PM2 config for the pi dispatcher window (port 8729).
//   pm2 start ecosystem.config.cjs
//   pm2 logs pi-dispatcher
//
// It proxies the front session's own bridge UI through the hub (PI_HUB_URL,
// default http://127.0.0.1:8730) and supervises the front: when the front is
// missing it runs `node bin/dispatch.js init-front` as a child, so `pm2 start`
// brings the front up by itself and keeps it alive (a closed front comes back).
// PI_DISPATCHER_SUPERVISE=0 turns the supervisor off; `pm2 stop pi-dispatcher`
// stops supervising.
module.exports = {
  apps: [
    {
      name: "pi-dispatcher",
      script: "bin/serve.js",
      cwd: __dirname,
      // Like the hub: a restart signals only this process, never a detached child
      // (the CLI's confirmers run in their own process groups) nor a running
      // init-front child, which finishes alone under dispatch.lock.
      treekill: false,
      env: {
        PI_DISPATCHER_PORT: "8729",
      },
    },
  ],
};
