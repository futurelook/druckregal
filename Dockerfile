# Alle Pakete sind reines JavaScript: Diese Stufe läuft immer auf dem Baurechner, auch für ARM-Images.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
RUN mkdir -p /empty/library /empty/data

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY --from=build --chown=node:node /empty/ /
ENV DRUCKREGAL_DOCKER=1 LIBRARY_DIR=/library DATA_DIR=/data HOST=0.0.0.0 PORT=8080
# Startet als root, richtet die Rechte der Ordner ein und läuft dann als PUID:PGID weiter (server/docker.js)
EXPOSE 8080
HEALTHCHECK --interval=30s CMD node -e "fetch('http://127.0.0.1:8080/').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
CMD ["node", "server/docker.js"]
