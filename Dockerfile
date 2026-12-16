# syntax=docker/dockerfile:1.7
# ============================================================================
# TripAtlas 应用镜像（server + web 同源托管）
#
# 单容器自包含：一个镜像同时提供 UI 静态产物与 API；默认使用内嵌 SQLite，
# 通过数据卷持久化。`docker compose --profile postgres up -d` 可切换 Postgres。
# 前端在镜像内构建，地图凭证通过 build-arg 传入，不写入镜像层默认值：
#   高德：--build-arg VITE_AMAP_KEY=xxx [--build-arg VITE_AMAP_SECURITY_CODE=yyy]
#   腾讯：--build-arg VITE_TMAP_KEY=xxx
# ============================================================================

# ─────────────────────────── builder ───────────────────────────
FROM node:24-bookworm-slim AS builder
WORKDIR /build

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json packages/core/tsconfig.build.json packages/core/
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/tsconfig.build.json packages/shared/
COPY packages/local-data/package.json packages/local-data/tsconfig.json packages/local-data/
COPY packages/ui/package.json packages/ui/tsconfig.json packages/ui/
COPY apps/server/package.json apps/server/tsconfig.json apps/server/tsconfig.build.json apps/server/
COPY apps/web/package.json apps/web/tsconfig.json apps/web/vite.config.ts apps/web/tailwind.config.ts apps/web/postcss.config.js apps/web/index.html apps/web/
COPY apps/mobile/package.json apps/mobile/tsconfig.json apps/mobile/vite.config.ts apps/mobile/index.html apps/mobile/
RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web

ARG VITE_AMAP_KEY=""
ARG VITE_AMAP_SECURITY_CODE=""
ARG VITE_TMAP_KEY=""
ARG VITE_API_BASE_URL=""
ENV VITE_AMAP_KEY=$VITE_AMAP_KEY \
    VITE_AMAP_SECURITY_CODE=$VITE_AMAP_SECURITY_CODE \
    VITE_TMAP_KEY=$VITE_TMAP_KEY \
    VITE_API_BASE_URL=$VITE_API_BASE_URL

RUN npm run build --workspace=@tripatlas/shared \
 && npm run build --workspace=@tripatlas/core \
 && npm run build --workspace=@tripatlas/server \
 && npm run build --workspace=@tripatlas/web

# ─────────────────────────── runtime ───────────────────────────
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/shared/package.json packages/shared/
COPY packages/local-data/package.json packages/local-data/
COPY packages/ui/package.json packages/ui/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/mobile/package.json apps/mobile/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /build/packages/shared/dist /app/packages/shared/dist
COPY --from=builder /build/packages/core/dist /app/packages/core/dist
COPY --from=builder /build/apps/server/dist /app/apps/server/dist
COPY --from=builder /build/apps/web/dist /app/apps/web/dist

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/backup.sh /usr/local/bin/backup.sh
COPY docker/backup-sqlite.mjs /usr/local/bin/backup-sqlite.mjs
RUN set -e; \
    chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/backup.sh; \
    mkdir -p /app/data /app/backups; \
    chown -R node:node /app; \
    command -v setpriv >/dev/null 2>&1 || { echo "setpriv not found: need util-linux in runtime image" >&2; exit 1; }

USER root
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "apps/server/dist/index.js"]
