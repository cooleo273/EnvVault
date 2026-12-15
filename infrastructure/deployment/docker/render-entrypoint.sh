#!/bin/sh
# Render mounts secret files under /etc/secrets owned by root and readable by
# root only, and offers no setting for the container user. This copies the key
# files to a directory the service user can read, then drops root for good, so
# the API itself never runs privileged.
set -eu
umask 077

KEYS=/run/envvault/keys
# The umask above would leave the parent closed to the service user, who then
# could not reach its own key directory.
mkdir -p /run/envvault
chmod 0711 /run/envvault
mkdir -p "$KEYS"
for name in keyring.json integrity.json; do
  if [ -f "/etc/secrets/$name" ]; then
    cp "/etc/secrets/$name" "$KEYS/$name"
    chmod 0400 "$KEYS/$name"
  fi
done
chown -R 10001:10001 "$KEYS"
chmod 0500 "$KEYS"

exec su-exec 10001:10001 "$@"
