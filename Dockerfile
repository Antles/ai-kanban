FROM node:24-alpine

LABEL org.opencontainers.image.source=https://github.com/Antles/ai-kanban \
      org.opencontainers.image.licenses=MIT

WORKDIR /app
ENV NODE_ENV=production \
    KANBAN_DOCKER=1 \
    HOST=0.0.0.0 \
    PORT=8080 \
    DB_PATH=/data/kanban.db \
    BACKUP_DIR=/backups \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

# No npm dependencies: the server uses only Node built-ins (http, sqlite).
# git is used read-only, for projects that set repo_path.
RUN apk add --no-cache git
COPY package.json ./
COPY src ./src
COPY public ./public
COPY docs ./docs

RUN mkdir -p /data /backups && chown node:node /data /backups
USER node
VOLUME /data /backups
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1

CMD ["node", "src/index.js"]
