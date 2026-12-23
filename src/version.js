import fs from 'node:fs';

// The running version: the board's page, /api/health, the API spec and the MCP server all report this one.
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
