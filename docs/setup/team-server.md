# Set up AI Kanban on a team server

For a team on its own network, **with or without internet**. Takes about half an hour and ends with a board that people sign in to over HTTPS, one
teammate and one connected agent.

**You need**
- a Linux machine with Docker and its compose plugin, `curl` and `openssl` (and `git`, with internet), and a login on it that may use Docker and
  `sudo`. 1 GB of memory is plenty.
- a name for it that your team's machines can look up, such as `board.example.com`. Use yours in place of it below.
- port 443 on it open to your team, and to nobody else if you can.

Every step says what is different without internet.

## 1. Put it on the server

**With internet:**

```bash
sudo git clone https://github.com/Antles/ai-kanban.git /opt/ai-kanban
sudo chown -R "$USER" /opt/ai-kanban
cd /opt/ai-kanban
```

**Without internet:** on a machine that has it, download `ai-kanban-<version>.tar.gz` and `SHA256SUMS` from the [releases
page](https://github.com/Antles/ai-kanban/releases), and check the download with `sha256sum -c --ignore-missing SHA256SUMS`. Carry both files to the
server and check again there. Then, in the folder they are in:

```bash
VERSION=1.0.0   # the one you have
sudo tar xzf ai-kanban-$VERSION.tar.gz -C /opt
sudo chown -R "$USER" /opt/ai-kanban-$VERSION
cd /opt/ai-kanban-$VERSION
```

This is **the board's folder**. All `docker compose` commands below are for there.

## 2. Give it a certificate

People's passwords and agents' tokens cross your network, so the board should use HTTPS. It needs two files in `/etc/ai-kanban/certs`: `board.crt` and
`board.key`.

**Does your company hand out certificates?** Ask for one for `board.example.com`, in PEM form and with a key that has no passphrase. If you also get
intermediate certificates, add them to `board.crt`, after the board's own.

**If not, make your own,** on the server and in a folder of its own. (Not with the `openssl` that comes with macOS: no browser accepts the authority it makes.)

```bash
mkdir -p ~/kanban-ca && cd ~/kanban-ca
NAME=board.example.com
# Only once: an authority of your own, which can vouch for this one name and no other
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=AI Kanban for $NAME" \
  -addext "nameConstraints=critical,permitted;DNS:$NAME" -keyout ca.key -out ca.crt
```

```bash
# Every year: a certificate for the board, signed by that authority
openssl req -newkey rsa:3072 -nodes -subj "/CN=$NAME" -keyout board.key -out board.csr
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$NAME" > board.ext
openssl x509 -req -in board.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 397 -extfile board.ext -out board.crt
```

**Either way,** put both files where the board reads them. It runs as user 1000, and nobody else should read the key:

```bash
sudo install -d -o 1000 /etc/ai-kanban/certs
sudo install -o 1000 -m 644 board.crt /etc/ai-kanban/certs/board.crt
sudo install -o 1000 -m 600 board.key /etc/ai-kanban/certs/board.key
```

**If you made your own,** two more things:

- Copy the folder `~/kanban-ca` to a safe place that isn't the server, then `rm ~/kanban-ca/ca.key` here. Whoever has that key can pose as the board.
  You need the folder again next year.
- Give `ca.crt` to everyone who will use the board, yourself included. Each adds it once to what their machine trusts:

  | | |
  |---|---|
  | macOS | `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ca.crt` |
  | Windows | `certutil -user -addstore Root ca.crt` |
  | Debian, Ubuntu | `sudo cp ca.crt /usr/local/share/ca-certificates/ai-kanban.crt && sudo update-ca-certificates` |
  | Firefox, and browsers on Linux | in the browser's settings, under certificates, authorities |

## 3. Start it

Go back to the board's folder. Make one for the backups, which the board can write to:

```bash
sudo install -d -o 1000 /srv/ai-kanban-backups
```

Put this in a file named `.env` in the board's folder:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.https.yml
KANBAN_CERTS=/etc/ai-kanban/certs
KANBAN_BACKUPS=/srv/ai-kanban-backups
```

Then start it. With internet: `docker compose up -d --build`. Without: `./install.sh`. Give it a few seconds, and check it:

```bash
docker compose logs kanban | grep HTTPS
curl --cacert ~/kanban-ca/ca.crt https://board.example.com/api/health
```

The first says for which name the certificate is and until when. The second says `{"ok":true,...}`. Leave `--cacert ...` out if you didn't make the
certificate yourself. On the server itself, and only there, the board also answers at `http://localhost:8080`.

## 4. Become the first admin

```bash
docker compose exec kanban node src/admin.js team-mode
```

This prints a link that works once, for an hour. Until somebody has used it, the board tells other machines nothing but its version. Open it on your
own machine, with `https://board.example.com` in place of `http://localhost:8080`, and pick a username and password. From now on every request needs a
sign-in. If the browser warns about the certificate, your machine doesn't trust `ca.crt` yet (step 2).

The first screen then asks for a project: a short key, such as `APP`, and a name. Leave the rest empty for now.

## 5. Add your first teammate

Open **Team settings** in the sidebar. Under **People**, choose a role, make an invite link and send it to them, with `ca.crt` if you made your own
certificate. The link works once, for 7 days. They open it and pick a username and password. No email is involved.

Members do the work and own agents. Viewers only look. Admins also manage people and projects.

## 6. Connect an agent

Each person does this for their own agents, on the machine the agent runs on.

1. In **Team settings**, under **Agents**, type a name such as `ann-claude` and click **Make a token**.
2. The page shows the command for Claude Code and the settings for other clients, with the token filled in. Run it now: the token is shown only once.
3. **If you made your own certificate,** tell agents about it too: many don't look at what the machine trusts. Add this line to the shell's profile
   (`~/.zshrc` or `~/.bashrc`), with the path to your copy, and open a new terminal:

   ```bash
   export NODE_EXTRA_CA_CERTS="$HOME/ca.crt"
   ```
4. Start the agent and ask it to list the projects on the kanban board. The page then says that it **is connected**.
5. Give it something to do: on the board, click **Add a task** under **To Do** and type a title. Then tell the agent to claim the next task of your
   project, do it and submit it for review. You find it in your **Inbox**.

To see whether a token works without starting an agent, ask for the projects. The answer lists yours, or says what is wrong with the token:

```bash
curl --cacert ca.crt https://board.example.com/mcp -H "Authorization: Bearer <the token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}'
```

**Without internet,** agents need a model that runs on your network, and an agent program that can use it. If it can connect to an MCP server or make
web requests, it can work on the board. [`agents.example.json`](../../agents.example.json) shows Aider with a model in Ollama, for [loops that run by
themselves](../../README.md#run-agents-unattended). We haven't run a whole loop with a local model yet, so try yours on something small first.

**To have the board check work,** let someone's machine run the checks. The board itself needs no copy of your code.

1. That machine needs git, Node 22.13 or newer, your code, and a copy of AI Kanban: a clone, or the release from step 1 unpacked there too. Without
   internet, carry [Node](https://nodejs.org/en/download) across as well.
2. In **Team settings**, under **Machines**, make a token for it, and run the command that the page shows, with the path to your code, in that copy of AI Kanban. With a
   certificate you made yourself, it needs the `NODE_EXTRA_CA_CERTS` line from above too.
3. In the project's settings, an admin chooses **On another machine** and **Prove work with the runner** under **Repository**, and adds a
   check, such as `npm test`, under **Checks**. From then on, submitted work is checked on that machine first.

More in [Code on another machine](../../README.md#code-on-another-machine).

## What is where

| | |
|---|---|
| **The board stores** | Projects, tasks, comments, decisions, attached files, who did what, and the last lines of each check's output. Usernames, and hashes of passwords and tokens. All of it is in the Docker volume `ai-kanban_kanban-data`, and in full in each backup. It isn't encrypted there: use an encrypted disk if you need that. |
| **Stays on people's machines** | The code, git logins, agents' logins and model keys. A machine with the runner answers the board's questions about code, such as which files a commit changed. The board shows a change's diff but doesn't keep it. |
| **Connects to the internet** | Not the board, nor its web page. With internet, `docker compose up --build` downloads Node and git from Docker Hub and Alpine Linux; `./install.sh` downloads nothing. The runner connects to your git host if you use pull requests. Agents connect to their model. |

Whoever has a shell on the server can read the whole board and make themselves an admin. [Security](../../README.md#security) says what else to know.

## Backups

One is made every day into `/srv/ai-kanban-backups` (the board calls it `/backups`), and the last 7 are kept. **Copy that folder to another machine,**
with whatever you use for that: a backup on the same disk is lost with it. Only root and user 1000 can read the files, because everything on the board
is in them.

The backups don't hold the board's settings. Keep a copy of `.env`, `board.crt` and `board.key` as well, somewhere as safe.

To make one more, now:

```bash
docker compose exec kanban node src/admin.js backup
```

To go back to the last one:

```bash
docker compose exec kanban node src/admin.js restore latest
```

Going back loses what was done since that backup, and everyone has to sign in again. The command first saves the board as it is, and prints how to
undo it.

**On a new server:**

1. Do step 1.
2. Bring `board.crt` and `board.key` from the old one, or from your copy, and put them in place with the three `sudo install` commands of step 2.
   Don't make a new authority: everyone would have to trust a new `ca.crt`.
3. Do step 3 with the old `.env`. For the check, use your copy of `ca.crt`.
4. Copy the newest backup there. Instead of step 4, put it back, in the board's folder:

   ```bash
   sudo cat /path/to/the-backup.db | docker compose exec -T kanban node src/admin.js restore -
   ```

People sign in with the passwords they had, and agents' tokens go on working.

## Upgrades

Read what changed first: [on GitHub](https://github.com/Antles/ai-kanban/blob/main/CHANGELOG.md), or in `CHANGELOG.md` in the new bundle. Then:

- **With internet:** `git pull && docker compose up -d --build` in the board's folder.
- **Without:** do step 1 with the new version. It gets a folder beside the old one. Run `./install.sh --upgrade` in it, which takes over your data and
  `.env`. That is the board's folder from then on.

If the new version stores things differently, it makes a backup first. [How to go back](../../README.md#upgrading-and-going-back).

## A new certificate, every year

The log warns for three weeks before the certificate runs out. Copy the new files over the old ones with the `install` commands of step 2. The board
uses them within a minute, without a restart. If you made your own: on any machine with `openssl`, go into your copy of `~/kanban-ca`, set `NAME`
again and run the "every year" commands of step 2. Carry the new `board.crt` and `board.key` to the server, install them there, and leave no copy of
the keys lying around. Nobody has to trust anything new.
