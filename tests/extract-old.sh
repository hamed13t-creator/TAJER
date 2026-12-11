#!/bin/sh
# Extract historical builds used by p1-upgrade.test.mjs. Usage: sh tests/extract-old.sh [outDir=/tmp/tajer-old]
OUT=${1:-/tmp/tajer-old}
for c in 20bb2ba ab6b434 2ffd7bc 682e418; do
  mkdir -p "$OUT/$c/i18n"
  git show "$c:index.html" > "$OUT/$c/index.html"
  for l in fr en; do git show "$c:i18n/$l.json" > "$OUT/$c/i18n/$l.json" 2>/dev/null || echo '{}' > "$OUT/$c/i18n/$l.json"; done
done
echo "extracted to $OUT"
