# TurfBuddie backend: production image (AWS Lightsail container service, linux/amd64).
# Settings come from the container's environment variables (Lightsail deployment), never
# from files in the image: .env* and secrets/ are excluded by .dockerignore.
# Base image pinned by digest (node:22-alpine); Dependabot proposes updates.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ENV NODE_ENV=production \
    PORT=4000
# Alpine security fixes released since the base image was built (e.g. busybox), then drop
# npm, npx, corepack and yarn: the app needs only node (less to patch, smaller image).
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# node directly (not npm start: cross-env is a dev dependency); PID 1 receives SIGTERM.
CMD ["node", "src/server.js"]
