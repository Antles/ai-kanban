import { createApp } from './server.js';
import { readConfig } from './config.js';
import { BoardError } from './upgrade.js';

const port = Number(process.env.PORT) || 8080;
// Localhost unless told otherwise; the Docker image sets HOST=0.0.0.0 and Compose publishes it on 127.0.0.1.
const host = process.env.HOST || '127.0.0.1';
const { dbPath, backups } = readConfig();

let app;
try {
  app = createApp({ dbPath, apiKey: process.env.API_KEY || '', directorKey: process.env.DIRECTOR_KEY || '', runnerKey: process.env.RUNNER_KEY || '', trustedProxies: process.env.TRUSTED_PROXIES || '', tls: { cert: process.env.TLS_CERT || '', key: process.env.TLS_KEY || '' }, backups, log: console.log });
} catch (err) {
  if (!(err instanceof BoardError)) throw err;
  console.error(err.message);
  process.exit(1);
}

// A port that somebody else has is no fault of the board's, so it says what to do instead of showing where it failed.
const taken = (name, wanted) => (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`Port ${wanted} is taken, perhaps by a board that is running already (http://localhost:${wanted}). To use another: ${name}=${wanted < 65535 ? wanted + 1 : wanted - 1} npm start`);
  process.exit(1);
};
app.server.once('error', taken('PORT', port));
app.server.listen(port, host, () => {
  console.log(`AI Kanban listening on http://localhost:${port}`);
  console.log(`  database: ${dbPath}`);
  console.log(`  backups:  ${backups.everyHours > 0 ? `every ${backups.everyHours} h to ${backups.dir}, the last ${backups.keep} kept` : 'off (BACKUP_HOURS=0)'}`);
  if (app.kanban.teams.mode() === 'team') {
    console.log('  team board: people sign in, and every request needs a sign-in');
    const unused = ['API_KEY', 'DIRECTOR_KEY', 'RUNNER_KEY'].filter((name) => process.env[name]);
    if (unused.length) console.log(`  not used on a team board: ${unused.join(', ')}`);
  } else {
    console.log(`  auth:     ${process.env.API_KEY ? 'API key required' : 'open (set API_KEY to require a key)'}`);
    console.log(`  director: ${process.env.DIRECTOR_KEY ? 'Director key required' : 'open: any client may act as the Director (set DIRECTOR_KEY)'}`);
    console.log(`  runner:   ${process.env.RUNNER_KEY ? 'results must be signed with the runner key' : 'open: results are accepted unsigned (set RUNNER_KEY)'}`);
  }
  if (['1', 'true', 'yes', 'on'].includes(String(process.env.HANDS_OFF ?? '').trim().toLowerCase())) {
    console.log('  hands-off: on by default. Agents review each other and nothing waits for the Director (HANDS_OFF)');
  }
  app.backups?.start();
});

// With a certificate, other machines come in here. Plain HTTP stays as it was, for this machine only unless HOST says otherwise.
if (app.secureServer) {
  const httpsPort = Number(process.env.HTTPS_PORT) || 8443;
  app.secureServer.once('error', taken('HTTPS_PORT', httpsPort));
  app.secureServer.listen(httpsPort, process.env.HTTPS_HOST || '0.0.0.0', () => console.log(`HTTPS on port ${httpsPort}: ${app.secureServer.certificate()}`));
}

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await app.close();
    process.exit(0);
  });
}
