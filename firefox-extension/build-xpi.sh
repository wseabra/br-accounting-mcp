#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_FILE="${SCRIPT_DIR}/accounting-dino-sync.xpi"

rm -f "$OUT_FILE"
cd "$SCRIPT_DIR"
zip -r "$OUT_FILE" manifest.json popup.html popup.css popup.js icons/
echo "Pacote gerado: $OUT_FILE"
