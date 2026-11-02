# The radiobox autopilot as a container, part of the retired Liquidsoap/Icecast
# stack (contrib/liquidsoap-stack/README.md). Build context: the repository
# root (docker compose -f contrib/liquidsoap-stack/docker-compose.yml build).
# Not rebuilt since the move to packages/radiobox on 2026-11-02.
FROM node:20-alpine AS builder

ENV TZ="Europe/Berlin"
WORKDIR /app

# Manifests first, so the dependency layer is cached.
COPY package.json yarn.lock ./
COPY packages/programme/package.json packages/programme/
COPY packages/publish/package.json packages/publish/
COPY packages/radiobox/package.json packages/radiobox/
COPY packages/studiobox/package.json packages/studiobox/
RUN yarn install --frozen-lockfile --ignore-scripts --silent

COPY . .
RUN yarn build:programme && yarn build:publish && yarn workspace @freieradios/radiobox build

FROM node:20-alpine

ENV TZ="Europe/Berlin"
RUN apk add --no-cache ffmpeg
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/programme/package.json ./packages/programme/
COPY --from=builder /app/packages/programme/dist ./packages/programme/dist
COPY --from=builder /app/packages/publish/package.json ./packages/publish/
COPY --from=builder /app/packages/publish/dist ./packages/publish/dist
COPY --from=builder /app/packages/radiobox/package.json ./packages/radiobox/
COPY --from=builder /app/packages/radiobox/dist ./packages/radiobox/dist

# The autopilot reads .env and its data folders from its own package folder.
WORKDIR /app/packages/radiobox
CMD [ "node", "dist/autopilot" ]
