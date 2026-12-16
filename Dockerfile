FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund --ignore-scripts
COPY server ./server
COPY public ./public
ENV PORT=8590 DATA_DIR=/data
VOLUME /data
CMD ["node", "server/index.js"]
