FROM oven/bun:1.3.9-debian@sha256:d48b40bf0106dc1e94462c7086fbf4e8aab97f0870db2c87a05ecf8765f964df

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends dbus-daemon gnome-keyring libsecret-tools \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY . .
RUN bun install --frozen-lockfile \
  && bun scripts/build-daemon.mjs \
  && chmod 0555 scripts/run-linux-secret-service-acceptance.sh

ENTRYPOINT ["dbus-run-session", "--", "/workspace/scripts/run-linux-secret-service-acceptance.sh"]
