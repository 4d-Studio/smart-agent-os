FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
# the claude CLI — the substrate for every headless background run (SPEC §7);
# pinned so image builds are reproducible
RUN npm install -g @anthropic-ai/claude-code@2.1.215
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
# seeds copied to the volume at boot if absent (src/volume/seed.ts):
# starter skills + the shared MCP config (SPEC §14)
COPY skills ./skills
COPY config/mcp.json ./config/mcp.json
# /data backs the named volume; pre-create it owned by node
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "dist/index.js"]
