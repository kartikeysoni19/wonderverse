FROM node:22-bookworm-slim

# Install ffmpeg (includes ffprobe) for MP3 verification and background ambience mixing
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

RUN mkdir -p /app/data/audio /app/data/ambience /app/data/metadata /app/data/quarantine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=10000
ENV FFMPEG_PATH=ffmpeg
ENV FFPROBE_PATH=ffprobe

EXPOSE 10000

CMD ["node", "dist/index.js"]
