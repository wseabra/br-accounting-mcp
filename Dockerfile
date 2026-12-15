FROM node:22-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=optional

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY skill ./skill
RUN npm run build

FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_PATH=/app/data/accounting.db

COPY package*.json ./
RUN npm ci --omit=dev --omit=optional

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/skill ./skill

RUN mkdir -p /app/data
EXPOSE 3000

CMD ["node", "dist/index.js"]
