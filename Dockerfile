FROM node:20-alpine

WORKDIR /app

# No npm dependencies — just the script.
COPY package.json ./
COPY server.mjs ./

# Persistent settings volume (admin-settings.json lives here).
RUN mkdir -p /data
ENV ADMIN_SETTINGS_PATH=/data/admin-settings.json

EXPOSE 3001

CMD ["node", "server.mjs"]
