FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci && npm cache clean --force
COPY . .
ENV NODE_ENV=production DATA_DIR=/data CONFIG_FILE=/config/config.json PORT=3000
# běh pod neprivilegovaným uživatelem; /data musí patřit jemu (PGlite bez DATABASE_URL)
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# přímo node (ne npx), aby SIGTERM došel aplikaci a ta se ukončila řádně
CMD ["node", "--import", "tsx", "src/main.ts"]
