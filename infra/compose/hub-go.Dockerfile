# NetSchool Go hub image: `hub` va `netschool-admin`, migratsiyalar (apps/api/drizzle) va panel (apps/web).
# Build konteksti — repo ildizi; nima kirishini yonidagi hub-go.Dockerfile.dockerignore ruxsat ro'yxati belgilaydi.
# Go modullari oflayn (ixtiyoriy): --build-context gomod=<GOMODCACHE>/cache/download --build-arg GOPROXY=file:///gomod
FROM scratch AS gomod

FROM golang:1.26.12 AS build
ARG GOPROXY=https://proxy.golang.org,direct
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly
WORKDIR /src
COPY apps/hub-go/go.mod apps/hub-go/go.sum ./
RUN --mount=type=bind,from=gomod,target=/gomod go mod download
COPY apps/hub-go .
RUN go build -trimpath -ldflags="-s -w" -o /out/ ./cmd/hub ./cmd/netschool-admin

FROM node:24-bookworm-slim AS web
RUN npm install -g pnpm@11.0.9
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @netschool/web... && pnpm --filter @netschool/web build

FROM alpine:3
# Vaqt bazasi: usiz binar ichiga qo'shilgan, Go versiyasidagi eskiroq tzdata ishlatiladi va quvvat jadvallari NestJS'dan farq qiladi.
# ffmpeg: imtihon yozuvi bo'laklarini bitta MP4 videoga qayta kodlashsiz (stream copy) birlashtirish uchun (ADR 0030).
RUN apk add --no-cache tzdata ffmpeg
COPY --from=build /out/hub /out/netschool-admin /usr/local/bin/
COPY apps/api/drizzle /app/drizzle
# Panel shu hub orqali beriladi (ADR 0011).
COPY --from=web /src/apps/web/dist /app/web
# NestJS image bilan bir xil yo'llar va egalik (uid 1000, u yerda `node`): volume'lar ikkalasida ham ishlaydi.
RUN mkdir -p /var/lib/netschool/packages /var/lib/netschool/files /var/lib/netschool/recordings \
  && chown 1000:1000 /var/lib/netschool/packages /var/lib/netschool/files /var/lib/netschool/recordings
ENV HUB_ADDR=0.0.0.0:8443 HUB_MIGRATIONS_DIR=/app/drizzle WEB_DIST_DIR=/app/web
USER 1000:1000
EXPOSE 8443 8444
CMD ["hub"]
