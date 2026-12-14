# syntax=docker/dockerfile:1.7
#
# EnvVault API image for Render (docs/launch-free-tier.md). Render builds the
# last stage of this file with the repository root as context. It differs from
# api.Dockerfile in one way: the container starts as root so the entrypoint can
# hand Render's secret files to the service user, and the API then runs as
# uid 10001 like everywhere else.

FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@envvault/api...
RUN pnpm --filter @envvault/api deploy --prod --legacy /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4000
RUN apk add --no-cache su-exec \
    && addgroup -S -g 10001 envvault && adduser -S -u 10001 -G envvault -H envvault
WORKDIR /app
COPY --from=build --chown=root:root /out ./
COPY --chown=root:root --chmod=0555 infrastructure/deployment/docker/render-entrypoint.sh /usr/local/bin/render-entrypoint
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/render-entrypoint"]
CMD ["node", "dist/main.js"]
