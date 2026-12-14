#!/usr/bin/env bash
set -euo pipefail
driver=${1:?Usage: bash scripts/dev/test-harness.sh DRIVER fixed|latest}
mode=${2:?Select fixed or latest}
adapter=packages/harness-adapter/tests
case "$driver" in
  codex) package=@openai/codex; version=0.174.0; test="$adapter/codex.native.test.mjs"; export HH_NATIVE_CODEX=1 ;;
  pi) package=@earendil-works/pi-coding-agent; version=1.5.2; test=packages/harness-driver-pi/tests/conversation.integration.test.mjs ;;
  openclaw) package=openclaw; version=2026.10.9; test="$adapter/openclaw.native.test.mjs"; export HH_NATIVE_OPENCLAW=1 ;;
  opencode) package=opencode-ai; version=1.19.5; test="$adapter/opencode-plugin.native.test.mjs"; export HH_NATIVE_OPENCODE=1 ;;
  dsh) package=@deepseek-ai/dsh; version=0.2.2-rc.5; test=packages/harness-driver-dsh/tests/conversation.native.test.mjs; export HH_NATIVE_DSH=1 ;;
  *) echo "Unknown harness: $driver" >&2; exit 2 ;;
esac
case "$mode" in
  fixed) ;;
  latest) version=latest ;;
  *) echo "Expected fixed or latest" >&2; exit 2 ;;
esac
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
npm install --prefix "$tools" --registry=https://registry.npmjs.org --no-audit --no-fund "$package@$version"
bin="$tools/node_modules/.bin"
export PATH="$bin:$PATH"
actual=$("$bin/$driver" --version)
echo "$driver ($mode): $actual"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  printf '%s (%s): %s\n' "$driver" "$mode" "$actual" >> "$GITHUB_STEP_SUMMARY"
fi
if [[ "$driver" == pi ]]; then export HH_TEST_PI_COMMAND="$bin/pi"; fi
if [[ "$driver" == dsh ]]; then export HH_DSH_COMMAND="$bin/dsh"; fi
pnpm --filter @hi-harness/harness-adapter build
node --test "$test"
