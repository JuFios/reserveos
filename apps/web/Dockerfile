FROM node:20-alpine
WORKDIR /app
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
COPY package.json package-lock.json* tsconfig.base.json ./
COPY apps/web apps/web
RUN npm install --workspace @reserveos/web --include-workspace-root && npm run build -w @reserveos/web
CMD ["npm", "start", "-w", "@reserveos/web"]
