FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --chmod=0644 app.mjs start.mjs package.json ./
# Every /api request needs the smoke credential (app.mjs, variant auth; REQ-DY-5).
RUN echo auth > /app/variant
USER node
ENTRYPOINT ["node", "/app/start.mjs"]
CMD ["server"]
