FROM node:24-slim AS base
WORKDIR /app
RUN npm install --global pnpm@10.34.3
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base
ENV NODE_ENV=production HOST=0.0.0.0
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/dist dist
COPY drizzle drizzle
# Photos go here unless S3 storage is set. Mount a volume on it to keep them.
RUN mkdir .data && chown node:node .data
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
