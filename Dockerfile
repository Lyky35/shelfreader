FROM node:26-slim

# Shelfreader — self-hosted comic/book/manga reader
WORKDIR /srv/shelfreader

# production dependencies first, for layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY public ./public

ENV DATA_DIR=/data \
    LIBRARY_DIR=/library \
    PORT=3000 \
    NODE_ENV=production \
    UV_THREADPOOL_SIZE=16

RUN mkdir -p /data /library
VOLUME ["/data"]

EXPOSE 3000

CMD ["node", "server/index.js"]