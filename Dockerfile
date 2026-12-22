# syntax=docker/dockerfile:1
# Origin API image (apps/api-ts) for the pnpm workspace.
FROM node:24-alpine AS build
WORKDIR /app
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api-ts/package.json apps/api-ts/
RUN pnpm install --frozen-lockfile --filter api-ts
# Copy only sources/config so the workspace node_modules layout is not clobbered.
COPY apps/api-ts/tsconfig.json apps/api-ts/tsconfig.build.json apps/api-ts/vitest.config.ts ./apps/api-ts/
COPY apps/api-ts/src ./apps/api-ts/src
RUN pnpm --filter api-ts build

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api-ts/package.json apps/api-ts/
RUN pnpm install --prod --frozen-lockfile --filter api-ts
COPY --from=build /app/apps/api-ts/dist ./apps/api-ts/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=2s --retries=5 CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "apps/api-ts/dist/index.js"]
