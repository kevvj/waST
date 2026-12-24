FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl && rm -rf /var/lib/apt/lists/*
# yt-dlp para bajar videos de links (Twitter/X, TikTok, Instagram, Reddit...).
RUN ARCH=$(uname -m) && case "$ARCH" in aarch64) F=yt-dlp_linux_aarch64 ;; *) F=yt-dlp_linux ;; esac \
  && curl -fsSL -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$F" && chmod 755 /usr/local/bin/yt-dlp
WORKDIR /app
ENV NODE_ENV=production FFMPEG_PATH=ffmpeg
COPY package*.json ./
# Sin scripts de instalación: ffmpeg viene del sistema y sharp/onnxruntime traen sus binarios.
RUN npm ci --omit=dev --ignore-scripts
COPY index.js ./
COPY src ./src
# Las redes sociales cambian seguido: yt-dlp se actualiza en cada arranque.
CMD ["sh", "-c", "yt-dlp -U >/dev/null 2>&1; exec node index.js"]
