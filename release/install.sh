#!/bin/sh
# Installs this version of AI Kanban with Docker, from the files in this folder. It never uses the internet.
#
#   ./install.sh             install it, or start it again after you change .env
#   ./install.sh --upgrade   replace the board already on this machine, keeping its data and settings
set -eu
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }

upgrade=no
case "${1:-}" in
  '') ;;
  --upgrade) upgrade=yes ;;
  *) die 'Usage: ./install.sh [--upgrade]' ;;
esac

version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
command -v docker >/dev/null 2>&1 || die "Docker isn't installed. Install it with its compose plugin, or run the board without Docker: npm start (Node 22.13 or newer)."
arch=$(docker version --format '{{.Server.Arch}}' 2>/dev/null) || die "Docker isn't running, or you aren't allowed to use it."
docker compose version >/dev/null 2>&1 || die "Docker's compose plugin is missing."
image="images/ai-kanban-$version-$arch.tar.gz"
[ -f "$image" ] || die "This bundle has no image for $arch machines."

if command -v sha256sum >/dev/null 2>&1; then sum=sha256sum; else sum='shasum -a 256'; fi
grep "  $image\$" SHA256SUMS | $sum -c - >/dev/null 2>&1 || die "$image is damaged: it doesn't match SHA256SUMS. Copy the bundle again. Nothing was changed."

# Only one board per machine: is one here already, started from another folder?
label() { docker inspect --format "{{index .Config.Labels \"com.docker.compose.$1\"}}" ai-kanban 2>/dev/null; }
if old=$(label project.working_dir) && [ "$old" != "$(pwd)" ] && [ "$old" != "$(pwd -P)" ]; then
  [ -n "$old" ] || die "There is already a container named ai-kanban, and docker compose didn't make it. Rename or remove it first. Nothing was changed."
  [ "$upgrade" = yes ] || die "A board is already installed on this machine, from $old. Nothing was changed.
To replace it with version $version and keep its data and settings: ./install.sh --upgrade"
  [ -d "$old" ] || [ -f .env ] || die "The board's old folder, $old, is gone, and its settings with it. Write them to .env here (see .env.example), then run this again. Nothing was changed."
  umask 077
  for file in .env agents.json; do
    if [ -f "$old/$file" ] && [ ! -f "$file" ]; then
      cp "$old/$file" "$file"
      say "Copied $file from $old"
    fi
  done
  # The data is in volumes named after the project it was first started as.
  project=$(label project)
  if [ "$project" != ai-kanban ] && ! grep -q '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null; then
    printf '\n# The volumes with the data are named after this.\nCOMPOSE_PROJECT_NAME=%s\n' "$project" >> .env
  fi
fi

say "Loading AI Kanban $version for $arch..."
docker load -q -i "$image" >/dev/null
docker tag "ai-kanban:$version-$arch" "ai-kanban:$version"
docker compose up -d

# A big board takes a while the first time: it is backed up before an upgrade.
tries=0
until docker compose exec -T kanban wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$(docker inspect --format '{{.RestartCount}}' ai-kanban 2>/dev/null || echo 0)" -gt 1 ]; then
    docker compose stop >/dev/null 2>&1 || true
    docker compose logs --no-log-prefix --tail 12 kanban >&2 || true
    die "The board doesn't start, so it was stopped. The reason is above."
  fi
  [ "$tries" -ne 20 ] || say "Still waiting for it to answer..."
  [ "$tries" -lt 600 ] || die "It started, but didn't answer within 10 minutes. See why: docker compose logs"
  sleep 1
done
address=$(docker compose port kanban 8080)
say "AI Kanban $version is running: http://localhost:${address##*:}"
