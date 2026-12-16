#!/bin/sh
# Runs the command with an NSS database in HOME that trusts the test CA (Chromium reads $HOME/.pki/nssdb).
set -eu
mkdir -p "$HOME/.pki"
cp -r /opt/e2e-nss "$HOME/.pki/nssdb"
exec "$@"
