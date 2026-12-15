FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/reserve-core packages/reserve-core
COPY apps/api apps/api
RUN npm install --workspace @reserveos/core --workspace @reserveos/api --include-workspace-root \
 && npm run build:core && npm run build -w @reserveos/api
CMD ["node", "apps/api/dist/main"]
