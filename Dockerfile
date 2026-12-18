# The first FROM supplies the exact Node version for CI and local setup.
FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS compiled
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/jeb/package.json ./apps/jeb/package.json
COPY apps/knowledge/package.json ./apps/knowledge/package.json
COPY apps/pubchi/package.json ./apps/pubchi/package.json
COPY packages/bot-kit/package.json ./packages/bot-kit/package.json
COPY packages/pubchi-schemas/package.json ./packages/pubchi-schemas/package.json
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
COPY packages/bot-kit ./packages/bot-kit
COPY apps/jeb ./apps/jeb
COPY scripts/copy-build-assets.mjs ./scripts/copy-build-assets.mjs
COPY scripts/clean-build.mjs ./scripts/clean-build.mjs
RUN npm run build:jeb

FROM compiled AS build
COPY tsconfig.json tsconfig.drill.json ./
COPY scripts/warm-embeddings.ts ./scripts/warm-embeddings.ts
COPY scripts/killswitch-drill.ts ./scripts/killswitch-drill.ts
COPY sources.yaml ./sources.yaml
COPY personas ./personas
ENV JEB_MODEL_CACHE=/app/.cache/jeb-models
ENV JEB_EMBED_DTYPE=q8
ENV JEB_MODEL_LOCAL_ONLY=0
# Keep the operator command while directing it only to Jeb's entry point.
RUN npm run build:drill \
  && ln -s ../apps/jeb/dist/jeb-main.js dist/main.js \
  && npx tsx scripts/warm-embeddings.ts \
  && npm pkg set --json 'workspaces=["apps/jeb","packages/bot-kit"]' \
  && npm pkg delete scripts devDependencies dependencies.@pubky/knowledge dependencies.@pubky/pubchi dependencies.@pubky/pubchi-schemas \
  && npm pkg set "scripts.start=node dist/main.js" \
  && npm prune --omit=dev --offline

FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --home /app jeb \
  && mkdir -p /app/.cache/jeb-models \
  && chown -R jeb:jeb /app
USER jeb
COPY --from=build --chown=jeb:jeb /app/node_modules ./node_modules
COPY --from=build --chown=jeb:jeb /app/packages/bot-kit/package.json ./packages/bot-kit/package.json
COPY --from=build --chown=jeb:jeb /app/packages/bot-kit/dist ./packages/bot-kit/dist
COPY --from=build --chown=jeb:jeb /app/apps/jeb/package.json ./apps/jeb/package.json
COPY --from=build --chown=jeb:jeb /app/apps/jeb/dist ./apps/jeb/dist
COPY --from=build --chown=jeb:jeb /app/dist ./dist
COPY --from=build --chown=jeb:jeb /app/package.json ./
COPY --from=build --chown=jeb:jeb /app/sources.yaml ./sources.yaml
COPY --from=build --chown=jeb:jeb /app/personas ./personas
COPY --from=build --chown=jeb:jeb /app/.cache/jeb-models /app/.cache/jeb-models
ENV NODE_ENV=production
ENV JEB_MODEL_CACHE=/app/.cache/jeb-models
ENV JEB_EMBED_DTYPE=q8
ENV JEB_MODEL_LOCAL_ONLY=1

# Keep this target identical to Dockerfile.pubchi for hosts that support build targets.
FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS pubchi-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/jeb/package.json ./apps/jeb/package.json
COPY apps/knowledge/package.json ./apps/knowledge/package.json
COPY apps/pubchi/package.json ./apps/pubchi/package.json
COPY packages/bot-kit/package.json ./packages/bot-kit/package.json
COPY packages/pubchi-schemas/package.json ./packages/pubchi-schemas/package.json
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
COPY packages/pubchi-schemas ./packages/pubchi-schemas
COPY packages/bot-kit ./packages/bot-kit
COPY apps/pubchi ./apps/pubchi
COPY scripts/copy-build-assets.mjs ./scripts/copy-build-assets.mjs
COPY scripts/copy-runtime-kit.mjs ./scripts/copy-runtime-kit.mjs
COPY scripts/clean-build.mjs ./scripts/clean-build.mjs
RUN npm run build:pubchi \
  && node scripts/copy-runtime-kit.mjs pubchi \
  && npm pkg set --json 'workspaces=["apps/pubchi","packages/bot-kit","packages/pubchi-schemas"]' \
  && npm pkg delete --workspace @pubky/bot-kit --workspace @pubky/pubchi --include-workspace-root \
       scripts devDependencies dependencies.@pubky/jeb dependencies.@pubky/knowledge \
       dependencies.@huggingface/transformers dependencies.sharp dependencies.yaml dependencies.@prometheus-io/client \
  && npm pkg delete --workspace @pubky/pubchi exports types \
  && npm pkg set --workspace @pubky/pubchi main=dist/pubchi-main.js "scripts.start=node dist/pubchi-main.js" \
  && npm prune --omit=dev --offline \
  && rm node_modules/@pubky/pubchi

FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS pubchi
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --home /app pubchi
USER pubchi
COPY --from=pubchi-build /app/node_modules ./node_modules
COPY --from=pubchi-build /app/packages/bot-kit/package.json ./packages/bot-kit/package.json
COPY --from=pubchi-build /app/dist-pubchi-kit ./packages/bot-kit/dist
COPY --from=pubchi-build /app/packages/pubchi-schemas/package.json ./packages/pubchi-schemas/package.json
COPY --from=pubchi-build /app/packages/pubchi-schemas/dist ./packages/pubchi-schemas/dist
COPY --from=pubchi-build /app/apps/pubchi/dist ./dist
COPY --from=pubchi-build /app/apps/pubchi/package.json ./
ENV NODE_ENV=production
ENTRYPOINT ["node", "dist/pubchi-main.js"]

FROM runtime AS jeb
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--role", "all"]
