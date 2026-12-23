# Set up AI Kanban in your own cloud

For a team that works from different places. Takes about half an hour and ends with a board on your own virtual machine, reached over HTTPS, with one
teammate and one connected agent.

If only your office or VPN has to reach it, the [team server](team-server.md) guide is the better one, in the cloud too.

**You need**
- a small Linux virtual machine from any provider, with a public address. 1 CPU, 1 GB of memory and 20 GB of disk are plenty.
- Docker and its compose plugin on it: [how to install them](https://docs.docker.com/engine/install/). Your login there needs `sudo`, and
  [to be in the `docker` group](https://docs.docker.com/engine/install/linux-postinstall/).
- a domain name you can add records to. `board.example.com` stands for yours below. Names with a certificate are listed publicly, so choose one that
  gives nothing away.

## 1. Point the name at the machine

- Add a DNS record of type `A` for `board.example.com` with the machine's address (and `AAAA` if it has an IPv6 address).
- In your provider's firewall, let in ports 80 and 443 from everywhere, and 22 (SSH) from where you are. Nothing else.

## 2. Start the board

On the machine:

```bash
sudo git clone https://github.com/Antles/ai-kanban.git /opt/ai-kanban
sudo chown -R "$USER" /opt/ai-kanban
cd /opt/ai-kanban
sudo install -d -o 1000 /srv/ai-kanban-backups   # the board runs as user 1000
```

Put this in a file named `.env` in that folder, with your own domain name:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.caddy.yml
KANBAN_DOMAIN=board.example.com
KANBAN_BACKUPS=/srv/ai-kanban-backups
```

Start it:

```bash
docker compose up -d --build
```

This starts the board and [Caddy](https://caddyserver.com), a web server that gets a certificate from Let's Encrypt and renews it by itself. After a
minute, check from your own machine:

```bash
curl https://board.example.com/api/health
```

It says `{"ok":true,...}`. If not, `docker compose ps -a` shows whether both are up, and
`docker compose logs caddy` says why there is no certificate. Most often the name doesn't point to the machine yet, or port 80 or 443 is
closed.

## 3. Become the first admin

On the machine:

```bash
docker compose exec kanban node src/admin.js team-mode
```

This prints a link that works once, for an hour. Until somebody has used it, the board tells other machines nothing but its version. Open it on your
own machine, with `https://board.example.com` in place of `http://localhost:8080`, and pick a username and a long password: anyone on the internet can
open the sign-in page. From now on every request needs a sign-in.

The first screen then asks for a project: a short key, such as `APP`, and a name. Leave the rest empty for now.

## 4. Add your first teammate

Open **Team settings** in the sidebar. Under **People**, choose a role, make an invite link and send it to them. It works once, for 7 days. They open
it and pick a username and password. No email is involved.

Members do the work and own agents. Viewers only look. Admins also manage people and projects.

## 5. Connect an agent

Each person does this for their own agents, on the machine the agent runs on.

1. In **Team settings**, under **Agents**, type a name such as `ann-claude` and click **Make a token**.
2. The page shows the command for Claude Code and the settings for other clients, with the token filled in. Run it now: the token is shown only once.
3. Start the agent and ask it to list the projects on the kanban board. The page then says that it **is connected**.
4. Give it something to do: on the board, click **Add a task** under **To Do** and type a title. Then tell the agent to claim the next task of your
   project, do it and submit it for review. You find it in your **Inbox**.

To see whether a token works without starting an agent, ask for the projects. The answer lists yours, or says what is wrong with the token:

```bash
curl https://board.example.com/mcp -H "Authorization: Bearer <the token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}'
```

**To have the board check work,** let someone's machine run the checks. The board itself needs no copy of your code.

1. That machine needs git, Node 22.13 or newer, your code, and a clone of AI Kanban.
2. In **Team settings**, under **Machines**, make a token for it, and run the command that the page shows, with the path to your code, in that clone.
3. In the project's settings, an admin chooses **On another machine** and **Prove work with the runner** under **Repository**, and adds a
   check, such as `npm test`, under **Checks**. From then on, submitted work is checked on that machine first.

More in [Code on another machine](../../README.md#code-on-another-machine).

## What is where

| | |
|---|---|
| **The board stores** | Projects, tasks, comments, decisions, attached files, who did what, and the last lines of each check's output. Usernames, and hashes of passwords and tokens. All of it is in the Docker volume `ai-kanban_kanban-data`, and in full in each backup. Turn on your provider's disk encryption: the board doesn't encrypt it. |
| **Stays on people's machines** | The code, git logins, agents' logins and model keys. A machine with the runner answers the board's questions about code, such as which files a commit changed. It connects to the board, never the other way round. The board shows a change's diff but doesn't keep it. |
| **Connects to the internet** | The board itself never does, nor does its web page load anything from elsewhere. Caddy connects to Let's Encrypt for the certificate. `docker compose up --build` downloads from Docker Hub and Alpine Linux. The runner connects to your git host if you use pull requests, and agents to their model. |

Whoever can sign in to the machine can read the whole board. [Security](../../README.md#security) says what else to know.

## Backups

One is made every day into `/srv/ai-kanban-backups` on the machine (the board calls it `/backups`), and the last 7 are kept. Get them off it as well:
a backup on the same disk is lost with it. From another machine that can sign in to it with an SSH key, once a day (`you` is your login there):

```bash
rsync -a --rsync-path="sudo rsync" you@board.example.com:/srv/ai-kanban-backups/ ~/kanban-backups/
```

It takes `sudo` because only root and user 1000 can read them: everything on the board is in them. If `id -u` there says 1000, leave `--rsync-path` out. If
`sudo` asks for a password, this can't run unattended: sign in as root for it. Your provider's disk snapshots are a good second
copy. Keep a copy of `.env` too: the backups don't hold the board's settings.

To make one more now, on the machine, in `/opt/ai-kanban`:

```bash
docker compose exec kanban node src/admin.js backup
```

To go back to the last one:

```bash
docker compose exec kanban node src/admin.js restore latest
```

Going back loses what was done since that backup, and everyone has to sign in again. The command first saves the board as it is, and prints how to
undo it.

**On a new machine,** do steps 1 and 2, with the old `.env`. Copy the newest backup there, for example with `scp`. Then,
instead of step 3:

```bash
sudo cat /path/to/the-backup.db | docker compose exec -T kanban node src/admin.js restore -
```

People sign in with the passwords they had, and agents' tokens go on working.

## Upgrades

Read [what changed](https://github.com/Antles/ai-kanban/blob/main/CHANGELOG.md) first. Then, in `/opt/ai-kanban`:

```bash
git pull && docker compose pull caddy && docker compose up -d --build
```

If the new version stores things differently, it makes a backup first. [How to go back](../../README.md#upgrading-and-going-back). The certificate
renews itself.
