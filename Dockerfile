# Die Oberfläche ist reines JavaScript: einmal auf der eigenen Architektur bauen, für alle verwenden.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY tsconfig.json vite.config.ts ./
COPY scripts scripts
COPY public public
COPY src src
COPY test test
COPY e2e e2e
RUN npm run build
# Nur was zur Laufzeit gebraucht wird. Ohne native Module, deshalb ebenfalls architekturunabhängig.
RUN npm prune --omit=dev --no-audit --no-fund && mkdir /data

FROM node:26-alpine
ENV NODE_ENV=production DATA_DIR=/data LISTEN_HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /data /data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/src/server src/server
COPY --from=build /app/src/shared src/shared
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/server/main.ts"]
