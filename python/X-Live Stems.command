#!/bin/bash
# Double-click to open X-Live Stems in your browser. Close this window to quit.
cd "$(dirname "$0")"
exec /usr/bin/python3 xlive_stems.py "$@"
