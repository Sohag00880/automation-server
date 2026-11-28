FROM mcr.microsoft.com/playwright:v1.65.0-noble
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY db ./db
RUN npm run build && npm prune --omit=dev && mkdir -p /app/.data/browser && chown -R pwuser:pwuser /app
USER pwuser
ENV NODE_ENV=production PORT=5000 BROWSER_DATA_DIR=/app/.data/browser
EXPOSE 5000
CMD ["node", "dist/index.js"]
