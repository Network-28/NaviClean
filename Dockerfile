FROM node:24-bookworm-slim AS build
ARG VITE_APP_BRANCH=unknown
ENV VITE_APP_BRANCH=$VITE_APP_BRANCH
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build \
  && npm prune --omit=dev \
  && npm cache clean --force

FROM node:24-bookworm-slim AS runtime
# yt-dlp is pinned (with its own pinned dependencies) so two builds of the same commit download
# the same way. Bump it when YouTube changes break downloads: check https://pypi.org/project/yt-dlp/.
ARG YTDLP_VERSION=2026.12.6
ENV NODE_ENV=production \
    PORT=8080 \
    PUID=1000 \
    PGID=1000 \
    NAVICLEAN_DATA_DIR=/data \
    NAVICLEAN_MUSIC_DIR=/music \
    NAVICLEAN_TRUST_PROXY=1 \
    NAVICLEAN_SECURE_COOKIES=auto \
    NAVICLEAN_COOKIE_SAMESITE=lax

WORKDIR /app
COPY package*.json ./
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    gosu \
    libchromaprint-tools \
    python3 \
    python3-pip \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m pip install --no-cache-dir --break-system-packages "yt-dlp[default,pin]==${YTDLP_VERSION}"

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN mkdir -p /data /music \
  && chown -R node:node /data /music /app \
  && chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
STOPSIGNAL SIGTERM
VOLUME ["/data", "/music"]
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/server/index.js"]
