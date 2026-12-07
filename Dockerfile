FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev

RUN mkdir -p server public
COPY index.js auth.js questions.js storage.js ./server/
COPY index.html app.js questions-data.js ./public/

ENV NODE_ENV=production
ENV PORT=3000
ENV TRUST_PROXY=true

EXPOSE 3000

CMD ["node", "server/index.js"]
