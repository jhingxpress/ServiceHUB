# Static web preview image for the Expo web export (dist/).
# Build off-VPS:  npx expo export --platform web && docker build -f deploy/web/Dockerfile .
FROM nginx:1.27-alpine

COPY dist/ /usr/share/nginx/html/
COPY deploy/web/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=4 --start-period=10s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
