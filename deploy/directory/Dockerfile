FROM node:24-alpine
WORKDIR /app
COPY server.mjs healthcheck.mjs ./
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["node", "healthcheck.mjs"]
CMD ["node", "server.mjs"]
