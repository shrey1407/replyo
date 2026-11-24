# syntax=docker/dockerfile:1
#
# One recipe for every Replyo image (D-040):
#   docker build --build-arg APP=api --target service .        (api, worker, migrate, mock-channels)
#   docker build --build-arg APP=dashboard --target dashboard .

ARG NODE_VERSION=24

# ---- build: install the workspace once, then bundle the requested app -------------------
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --frozen-lockfile
COPY . .
RUN pnpm install --offline --frozen-lockfile
ARG APP
RUN test -n "$APP" && pnpm --filter "@replyo/${APP}" build

# ---- service: one bundled file on a distroless, non-root Node runtime --------------------
# No shell, no package manager, no node_modules: very little for an attacker to use.
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS service
WORKDIR /app
ENV NODE_ENV=production
ARG APP
# dist/ is the whole service: the bundle, its source map and the SQL migrations.
COPY --from=build /repo/apps/${APP}/dist ./dist
USER nonroot
CMD ["--enable-source-maps", "dist/index.js"]

# ---- dashboard: static files served by an unprivileged nginx -----------------------------
FROM nginxinc/nginx-unprivileged:1.29-alpine AS dashboard
COPY apps/dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/dashboard/dist /usr/share/nginx/html
