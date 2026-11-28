# syntax=docker/dockerfile:1

# ============================================================================
# AWKUM ClassHub — Reproducible Multi-Stage Production Dockerfile (Cloud Run)
# Compatible with Node.js >=24.12.0 (satisfies firebase@13, firebase-admin@14 & vite@8)
# ============================================================================

# Stage 1: Build the React + Vite production frontend bundle into /app/dist
FROM node:24-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src

RUN npm run build

# Stage 2: Install strictly production dependencies (omitting devDependencies)
FROM node:24-slim AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Stage 3: Minimal non-root production runtime image
FROM node:24-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV NPM_CONFIG_CACHE=/tmp/.npm

# Production dependencies only (includes tsx for `npm start`)
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules

# Server entrypoint, package manifest, TypeScript config, and required runtime modules
COPY --chown=node:node package.json tsconfig.json server.ts ./
COPY --chown=node:node src/server ./src/server
COPY --chown=node:node src/lib ./src/lib
COPY --chown=node:node src/data ./src/data

# Defense-in-depth: strip any test directories from the runtime image
RUN rm -rf /app/src/lib/__tests__

# Built Vite SPA + PWA assets served by server.ts in NODE_ENV=production
COPY --from=builder --chown=node:node /app/dist ./dist

USER node

EXPOSE 8080

# Executes `tsx -- server.ts`, binds to 0.0.0.0:$PORT, and reads secrets strictly from runtime env
CMD ["npm", "start"]
