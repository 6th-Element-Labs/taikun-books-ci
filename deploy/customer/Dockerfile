FROM node:22.23.2-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json LICENSE ./
COPY backend/ backend/
COPY dummy/ dummy/
COPY fixtures/ fixtures/
COPY fyo/ fyo/
COPY jobs/ jobs/
COPY models/ models/
COPY regional/ regional/
COPY reports/ reports/
COPY schemas/ schemas/
COPY scripts/ scripts/
COPY server/ server/
COPY src/ src/
COPY translations/ translations/
COPY utils/ utils/
COPY web/ web/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22.23.2-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9
WORKDIR /app
ARG BOOKS_REVISION=unknown
ENV NODE_ENV=production BOOKS_DATA_DIR=/var/lib/books BOOKS_REVISION=$BOOKS_REVISION
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web ./web
COPY --from=build /app/LICENSE ./
COPY deploy/customer/probe.mjs ./probe.mjs
RUN mkdir -m 0700 /var/lib/books && chown node:node /var/lib/books
USER node
CMD ["node", "dist/server.cjs"]
