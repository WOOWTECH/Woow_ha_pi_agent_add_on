#!/usr/bin/env bash
# GitHub CI only. No image build/push; disposable tmpfs, no host account data.
set -euo pipefail
image_id=$1
context=$2
arch=$3
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]]
name="ha-nonroot-${arch}-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
payload="$(mktemp -d "${RUNNER_TEMP:?}/ha-nonroot-${arch}.XXXXXX")"
cp "$context"/tests/ha-nonroot/* "$payload/"
cp "$context/tests/paseo-native-runtime.mjs" "$payload/"
chmod -R a+rX "$payload"
docker volume create "$name-data" >/dev/null
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name-data" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run --detach --name "$name" --network none --add-host supervisor:127.0.0.1 --memory 1g --pids-limit 256 \
  --mount "type=volume,source=$name-data,target=/data" \
  --mount "type=bind,source=${payload},target=/ha-nonroot,readonly" \
  --entrypoint /usr/bin/python3 "$image_id" -I -B /ha-nonroot/prepare.py >/dev/null
status=0
docker exec "$name" /usr/bin/python3 -I -B /ha-nonroot/verify.py \
  > "$RUNNER_TEMP/ha-nonroot-${arch}.json" 2> "$RUNNER_TEMP/ha-nonroot-${arch}.log" || status=$?
docker logs "$name" >> "$RUNNER_TEMP/ha-nonroot-${arch}.log" 2>&1
cat "$RUNNER_TEMP/ha-nonroot-${arch}.log"
cat "$RUNNER_TEMP/ha-nonroot-${arch}.json"
test "$status" -eq 0
# Restart the same container with its owned synthetic volume, without reseeding.
docker stop --time 10 "$name" >/dev/null
docker start "$name" >/dev/null
status=0
docker exec "$name" /usr/bin/python3 -I -B /ha-nonroot/verify.py \
  > "$RUNNER_TEMP/ha-nonroot-${arch}-restart.json" 2>> "$RUNNER_TEMP/ha-nonroot-${arch}.log" || status=$?
docker logs "$name" >> "$RUNNER_TEMP/ha-nonroot-${arch}.log" 2>&1
cat "$RUNNER_TEMP/ha-nonroot-${arch}-restart.json"
test "$status" -eq 0
