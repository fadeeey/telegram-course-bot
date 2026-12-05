FROM node:24.22.3-bookworm-slim

WORKDIR /app
RUN install -d -m 0700 -o node -g node /app/var
COPY --chown=node:node src/ src/
COPY --chown=node:node assets/ assets/

USER node
ENV HOST=0.0.0.0 PORT=8080 COURSE_DB=/app/var/demo.sqlite
EXPOSE 8080
CMD ["node", "src/server.mjs"]
