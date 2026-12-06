FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci --include=dev

COPY frontend/package*.json ./frontend/
RUN npm --prefix frontend ci --include=dev

COPY tsconfig.json tsconfig.build.json ./
COPY packages ./packages
COPY services ./services
COPY workers ./workers
COPY scripts ./scripts
COPY tests ./tests
COPY frontend ./frontend

RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV RUNTIME_MODE=local
ENV NO_VITE=1

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/frontend/dist ./frontend/dist
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/tests ./tests
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/services ./services
COPY --from=builder /app/workers ./workers
COPY --from=builder /app/tsconfig.json ./

EXPOSE 3000
CMD ["node", "dist/scripts/local-dev.js"]
