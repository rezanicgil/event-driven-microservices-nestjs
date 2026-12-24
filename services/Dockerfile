# One image definition for the four services. docker-compose.yml passes the name of the service.
FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY common/package.json common/
COPY services/order-service/package.json services/order-service/
COPY services/payment-service/package.json services/payment-service/
COPY services/inventory-service/package.json services/inventory-service/
COPY services/notification-service/package.json services/notification-service/
RUN npm ci

COPY common common
COPY services services
ARG SERVICE
RUN npx tsc --build services/$SERVICE

WORKDIR /app/services/$SERVICE
CMD ["node", "dist/main.js"]
