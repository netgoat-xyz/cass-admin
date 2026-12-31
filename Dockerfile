# syntax=docker/dockerfile:1

FROM node:26-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /repo
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
COPY apps/cas-admin/package.json apps/cas-admin/
COPY packages/design-system/package.json packages/design-system/
COPY packages/wafl/package.json packages/wafl/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts

FROM node:26-alpine AS builder
RUN apk add --no-cache libc6-compat
WORKDIR /repo
COPY --from=deps /repo/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps/cas-admin ./apps/cas-admin
ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production
RUN npm run build -w cas-admin

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS runner
LABEL org.opencontainers.image.description="Minimal hardened NetGoat CAS admin runtime" \
      org.opencontainers.image.base.name="gcr.io/distroless/nodejs26-debian13:nonroot"
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3200 \
    HOSTNAME=0.0.0.0 \
    NODE_OPTIONS=--max-old-space-size=256
COPY --from=builder --chown=nonroot:nonroot /repo/apps/cas-admin/.next/standalone ./
COPY --from=builder --chown=nonroot:nonroot /repo/apps/cas-admin/.next/static ./apps/cas-admin/.next/static
USER nonroot:nonroot
EXPOSE 3200
HEALTHCHECK --interval=15s --timeout=5s --retries=10 --start-period=25s CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:3200/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["apps/cas-admin/server.js"]
