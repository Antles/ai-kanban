// The git host's container in `npm run proof`: git's own server and as much of GitLab's API as is needed, for others on the network.
// Its people and their tokens come in through PEOPLE.
import fs from 'node:fs';
import { fakeGitLab } from '../fake-git-host.js';

const host = await fakeGitLab({
  tls: { cert: fs.readFileSync('/certs/server.crt'), key: fs.readFileSync('/certs/server.key') },
  listen: { name: 'git.test', host: '0.0.0.0', port: 8443 },
  people: JSON.parse(process.env.PEOPLE),
});
host.token = null; // Only its people have a way in.
console.log(`ready: ${host.origin}, in ${host.dir}`);
