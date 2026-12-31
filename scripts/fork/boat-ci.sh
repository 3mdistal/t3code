#!/usr/bin/env bash
# Sent by boat-ci.mjs from the trusted checkout. Only the sandbox runs the proposed merge.
set -eo pipefail
job=$1
commit=$2
base=$3
head=$4
exec 3>&1
exec >/tmp/job.log 2>&1
trap 'rc=$?; if ((rc)); then tail -c 32000 /tmp/job.log >&3; fi' EXIT

export CI=true RUNNER_TEMP=/tmp VP_DOWNLOAD_TIMEOUT=120
git init -q repo
cd repo
git remote add origin https://github.com/3mdistal/t3code.git
git fetch -q --no-tags --depth=2 origin "$commit"
git checkout -q --detach FETCH_HEAD
if [[ $(git rev-parse HEAD) != "$commit" ]]; then exit 1; fi
if [[ -n "$head" && $(git show -s --format=%P HEAD) != "$base $head" ]]; then
  echo "Expected the merge of $head into $base. Check the PR base or retry a stale merge ref."
  exit 1
fi
# Review the job list and commands whenever upstream changes the generated workflow.
if [[ $(git rev-parse HEAD:.github/workflows/fork-ci.yml) != fdd9b9c27018eef3ba73005ed659e282a0c22ca5 ]]; then
  echo "Fork CI changed. Compare boat-ci.sh with fork-ci.yml before updating its blob ID."
  exit 1
fi
git config --global user.name CI
git config --global user.email ci@example.invalid
git config --global init.defaultBranch main

if [[ $job == rust ]]; then
  if ! command -v rustup; then
    curl --retry 3 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
    . "$HOME/.cargo/env"
  fi
  rustup default stable
  rustup component add rustfmt
else
  version=$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)
  test -n "$version"
  curl --retry 3 -fsSL https://viteplus.dev/install.sh | VP_VERSION="$version" VP_NODE_MANAGER=yes bash
  . "$HOME/.config/vite-plus/env"
  vp env default "$(node -p "require('./package.json').engines.node")"
  if ! vp i --frozen-lockfile 2>&1 | tee /tmp/install.log; then
    grep -Eq 'ERR_PNPM_(TARBALL_FETCH|META_FETCH)|ECONNRESET|ETIMEDOUT' /tmp/install.log || exit 1
    echo "Retrying a failed dependency download" >&3
    vp i --frozen-lockfile
  fi
fi

chromium() {
  node "$1" install --only-shell chromium
  browser=$(find "$HOME/.cache/ms-playwright" -name chrome-headless-shell -type f -print -quit)
  test -n "$browser"
  if ldd "$browser" | grep 'not found'; then node "$1" install-deps chromium; fi
}

set -x
case "$job" in
  build|packages)
    sudo -n apt-get update -o Acquire::Languages=none
    sudo -n apt-get install -y libsecret-1-dev pkg-config xvfb xauth ;;
esac
case "$job" in
  lint|build|packages) vp run --filter @t3tools/desktop ensure:electron ;;
esac
case "$job" in
  lint)
    if [[ -n "$head" ]]; then
      git diff --no-renames --name-only "$base" HEAD >/tmp/paths
      node .github/scripts/ci-changes.cjs --paths /tmp/paths >/tmp/gates
      grep -qx mobile_native=false /tmp/gates || { echo "Native mobile checks require macOS"; exit 1; }
      git update-ref refs/remotes/origin/main "$base"
      vp run check:changed
    fi
    if test -f scripts/fork/boat-ci.test.mjs; then node --test scripts/fork/boat-ci.test.mjs; fi
    assets=$(git ls-files .github/pr-assets)
    test -z "$assets"
    vp run knip:check
    vp run --filter @t3tools/source-control-github generate --check
    vp run --filter t3 generate --check
    vp run --filter @t3tools/issue-tracker-linear generate --check
    vp run i18n:check
    vpr check ;;
  web[12])
    chromium apps/web/node_modules/playwright/cli.js
    vp run --filter @t3tools/web test --shard "${job#web}/2" --maxWorkers=4 ;;
  server[1-8])
    chromium apps/server/node_modules/playwright-core/cli.js
    export T3CODE_TRANSFER_BUDGET_REPORT_PATH=/tmp/t3code-transfer-budget.md
    export T3CODE_TRANSFER_BUDGET_RESULT_PATH=/tmp/thread-transfer-result.json
    export T3CODE_TRANSFER_BUDGET_SCENARIOS_PATH=/tmp/thread-transfer-scenarios.json
    export T3CODE_WIRE_BENCHMARK_REPORT_PATH=/tmp/t3code-wire-benchmark.md
    export T3CODE_WIRE_BENCHMARK_RESULT_PATH=/tmp/wire-transfer-benchmark.json
    vp run test:cached -- --shard "${job#server}/8" --concurrency 4 \
      --uncached apps/server/integration/transferBudgetV2.integration.test.ts \
      --uncached apps/server/integration/wireTransferBenchmark.integration.test.ts --verify-hits 1 apps/server
    for report in thread-transfer-result wire-transfer-benchmark; do
      if test -s "/tmp/$report.json"; then echo "$report" >&3; fi
    done ;;
  build)
    vp run build:desktop
    node apps/desktop/scripts/verify-preload-bundle.mjs
    node apps/server/scripts/cli.ts build-exe
    apps/server/dist-exe/t3 --version
    electron=$(node -p "require('./apps/desktop/node_modules/electron')")
    xvfb-run -a node scripts/smoke-desktop-app.ts --executable "$electron" --app apps/desktop \
      --artifacts-dir /tmp/desktop-launch-check
    chromium apps/web/node_modules/playwright/cli.js
    node apps/web/scripts/verify-built-boot.ts ;;
  packages)
    python3 -B .github/scripts/stage-preview-bundle.test.py
    node --test .github/scripts/{asc-next-build-number.test.mjs,check-nightly-release.test.cjs,thread-transfer-report.test.cjs,vercel-deployment-output.test.cjs,workflow-credentials.test.cjs}
    export T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH=/tmp/t3code-client-wire-benchmark.md
    export T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH=/tmp/client-wire-benchmark.json
    # Keep the mobile suite's cold imports inside the standard five-second timeout.
    vp run --filter @t3tools/mobile-nitro test --maxWorkers=2
    vp run --parallel --concurrency-limit 2 --filter '!@t3tools/mobile-nitro' --filter '!t3' --filter '!@t3tools/monorepo' --filter '!@t3tools/web' test
    test -s /tmp/client-wire-benchmark.json ;;
  rust)
    for crate in resource-monitor kde-snap-shot hyprland-snap-shot; do
      cargo fmt --manifest-path "native/$crate/Cargo.toml" -- --check
      cargo test --locked --manifest-path "native/$crate/Cargo.toml"
    done ;;
  smoke) node scripts/release-smoke.ts ;;
  *) echo "Unknown job $job"; exit 1 ;;
esac
echo "PASS $job $commit" >&3
