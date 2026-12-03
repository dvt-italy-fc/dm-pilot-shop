// The pilot's entry point. PILOT_READY (a setting of the environment, deploy.yaml) = "no" makes
// every request answer 503, so an update fails at Final check and DM rolls it back. Otherwise
// the application runs (app.mjs: server, worker, migrate, ...).
import http from 'node:http';

if (process.env.PILOT_READY === 'no' && (process.argv[2] ?? 'server') === 'server') {
  http
    .createServer((_req, res) => {
      res.writeHead(503);
      res.end();
    })
    .listen(Number(process.env.PORT ?? 8080));
  process.on('SIGTERM', () => process.exit(0));
} else {
  await import('./app.mjs');
}
