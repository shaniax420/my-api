FROM node:20-alpine

WORKDIR /app

# No npm dependencies — just the script and bundled catalogue.
COPY package.json ./
COPY server.mjs ./
COPY channels.json ./

# Persistent settings volume (admin-settings.json lives here).
RUN mkdir -p /data
ENV ADMIN_SETTINGS_PATH=/data/admin-settings.json

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3001/health || exit 1

CMD ["node", "server.mjs"]
