# NetSchool API image: build bosqichi esbuild bundle yaratadi, yakuniy image faqat prod dependency'lar bilan.
FROM node:24-bookworm-slim AS base
RUN npm install -g pnpm@11.0.9
WORKDIR /src
COPY . .

FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter @netschool/api...

FROM base AS build
RUN pnpm install --frozen-lockfile --filter @netschool/api... --filter @netschool/web... \
  && pnpm --filter @netschool/api build && pnpm --filter @netschool/web build

FROM node:24-bookworm-slim
ENV NODE_ENV=production
# Yozuv bo'laklarini bitta videoga qayta kodlashsiz birlashtirish uchun (ADR 0030).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app/apps/api
COPY --from=deps /src/node_modules /app/node_modules
COPY --from=deps /src/apps/api/node_modules /app/apps/api/node_modules
COPY --from=build /src/apps/api/package.json ./package.json
COPY --from=build /src/apps/api/dist ./dist
COPY --from=build /src/apps/api/drizzle ./drizzle
# Panel (apps/web) shu API orqali beriladi (ADR 0011).
COPY --from=build /src/apps/web/dist /app/web
ENV WEB_DIST_DIR=/app/web
# P2g paketlar volume'i shu katalogga ulanadi va egaligini undan oladi.
RUN mkdir -p /var/lib/netschool/packages /var/lib/netschool/files /var/lib/netschool/recordings \
  && chown node:node /var/lib/netschool/packages /var/lib/netschool/files /var/lib/netschool/recordings
USER node
EXPOSE 8443
CMD ["node", "dist/main.mjs"]
