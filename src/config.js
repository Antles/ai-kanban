// Where the board keeps its data, read the same way by the server (index.js) and the operator's command (admin.js).
import path from 'node:path';

const number = (value, fallback) => {
  const n = Number(value);
  return value === undefined || String(value).trim() === '' || !Number.isFinite(n) || n < 0 ? fallback : n;
};

export function readConfig(env = process.env) {
  const dbPath = env.DB_PATH || './data/kanban.db';
  return {
    dbPath,
    backups: {
      dir: env.BACKUP_DIR || path.join(path.dirname(dbPath), 'backups'),
      everyHours: number(env.BACKUP_HOURS, 24), // 0 turns the schedule off
      keep: Math.max(1, Math.floor(number(env.BACKUP_KEEP, 7))),
    },
  };
}
