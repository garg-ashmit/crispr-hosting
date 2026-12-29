# A static website for CRISPR hosting: everything in the folder "site" is served as it is.
FROM docker.io/nginxinc/nginx-unprivileged:1.29-alpine
COPY site /usr/share/nginx/html
# The platform runs every app as an unprivileged user anyway.
USER 10001
