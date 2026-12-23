# Changelog

Each version says what changed and whether you need to do anything when you upgrade. Versions follow
[semantic versioning](https://semver.org): only a new first number can need work from you.

## 1.0.0

The first release.

### New

- **Backups.** The board backs itself up every 24 hours if something changed, checks each copy and keeps the last 7. One command
  restores one. The sidebar says so when a backup fails.
- **Releases.** Images for Intel and ARM machines, and a bundle that installs without the internet.
- **The version** shows at the bottom of the sidebar and in `/api/health`.

### Upgrading

From a copy of the repository made before this release: pull, then `docker compose up -d --build`. Your data stays. Two things to
know:

- Backups go to a new Docker volume, `kanban-backups`. Each is a full copy of the board, so with the default of 7, allow 7 times its
  size, or set `KANBAN_BACKUP_KEEP`.
- Nothing else needs doing.
