FROM node:24.12.0-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=optional

COPY tsconfig.json tsconfig.test.json ./
COPY src ./src
COPY tests ./tests

RUN npm test
RUN npm run build

CMD ["npm", "start"]
