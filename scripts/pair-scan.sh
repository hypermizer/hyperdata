#!/usr/bin/env bash
set -euo pipefail
exec sudo /usr/bin/python3 "$(dirname "$(readlink -f "$0")")/pair-scan-cli.py" "$@"
