# Install AI Kanban from this bundle

Everything needed is in this folder. Installing and running the board uses no internet.

**You need** Docker with its compose plugin, on an Intel/AMD or ARM machine. To run agents on a machine, it also needs git and
Node 22.13 or newer.

## Check the download

Do this where you downloaded it, before you carry it to a closed network. `SHA256SUMS` comes with the release:

```bash
sha256sum -c SHA256SUMS        # on a Mac: shasum -a 256 -c SHA256SUMS
```

## Install

For a team, follow [docs/setup/team-server.md](docs/setup/team-server.md) instead: it adds HTTPS, sign-in, backups and the first agent.

```bash
tar xzf ai-kanban-*.tar.gz && cd ai-kanban-*/
./install.sh
```

It prints the board's address. Settings are in `.env`; run `./install.sh` again after you change them. On Windows, run these
commands in WSL.

**Without Docker:** `npm start` in this folder. It needs only Node.

## Upgrade

Unpack the new version beside the old one and run `./install.sh --upgrade` in it. It keeps your data, `.env` and `agents.json`.
Read what changed in [CHANGELOG.md](CHANGELOG.md) first: each version says whether there is anything for you to do.

## The runner and the loop

They run on the machine that has your repo and agents, from a copy of this folder:

```bash
npm run runner -- --help
npm run loop -- --help
```

Agents that use a hosted model still need to reach that model. On a closed network, use a local one: see "Run agents unattended"
in [README.md](README.md).

## What's inside

`SHA256SUMS` lists every file. The release's `-contents.txt` file also lists the software in the images, with versions and licenses.
