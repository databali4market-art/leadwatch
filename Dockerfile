FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ENV DATA_DIR=/data CONFIG_FILE=/config/config.json PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["npx", "tsx", "src/main.ts"]
