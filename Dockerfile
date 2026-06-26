FROM node:22-alpine

# better-sqlite3 needs native build tools
RUN apk add --no-cache python3 make g++

WORKDIR /app

# Copy shared lib (scanner, rate-limits — imported by server as ../../lib)
COPY package.json ./
COPY lib/ ./lib/

# Copy server
COPY claude-tracker-server/package*.json ./claude-tracker-server/
RUN cd claude-tracker-server && npm install --omit=dev

COPY claude-tracker-server/ ./claude-tracker-server/

EXPOSE 3050

WORKDIR /app/claude-tracker-server
CMD ["node", "server.js"]
