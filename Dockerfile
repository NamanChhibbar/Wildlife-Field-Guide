# Wildlife Field Guide: container image for Cloud Run (assignment §3.3).
FROM node:22-slim

WORKDIR /app

# Install production dependencies first, so this layer is cached until package*.json change.
COPY package*.json ./
RUN npm ci --omit=dev

# Application code (.dockerignore keeps .env, node_modules, logs, and PDFs out of the image).
COPY . .

# Secrets (SI_API_KEY, JWT_SECRET) are NOT baked in: Cloud Run passes them as environment variables.
# NODE_ENV=production marks the session cookie Secure (the deploy command sets it too).
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

# Run as the image's unprivileged "node" user instead of root.
USER node

CMD ["node", "server.js"]
