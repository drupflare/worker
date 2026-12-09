#!/usr/bin/env bash
# run-arm.sh <arm> <wasm> <glue> <outdir> [sites table]   one Drupal arm in the lane's local workerd
set -u
ARM="$1"; WASM="$2"; GLUE="$3"; OUT="$4"; SITES="${5:-0}"; TABLE="${6:-0}"
cd "$HOME/keel-rig/lanes/unified/worker"
mkdir -p "$OUT"
node experiments/unified-elastic/clock-server.mjs 8873 "$OUT" &
CP=$!
UNIFIED_WASM="$WASM" UNIFIED_GLUE="$GLUE" UNIFIED_ARM="$ARM" UNIFIED_SITES="$SITES" UNIFIED_TABLE="$TABLE" UNIFIED_CLOCK=8873 \
	DRUPFLARE_TEST_WORKERS=1 timeout 1500 node_modules/.bin/vitest run --config vitest.unified.config.ts --project=workers \
	${SPEC:-tests/integration/unified-bench.spec.ts} --reporter=verbose 2>&1 | grep -E 'UNIFIED|FAIL|Error|error|passed|failed|✓|✗|×' | head -80
rc=${PIPESTATUS[0]}
kill $CP 2>/dev/null
exit $rc
