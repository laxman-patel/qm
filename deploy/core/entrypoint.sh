#!/bin/sh
set -e
chown node:node /data
exec su-exec node:node "$@"
