#!/usr/bin/env bash
#
# 在真实的 dsh-docker 发布镜像里验证本插件：
#   1. 打包产物能通过 `dsh plugin add` 装进 profile，并自动登记为 bundle；
#   2. 重启后插件随 profile 加载，`/api/yimu-bill/status` 可以应答；
#   3. 「扫码登录」端点能真实连到一木云端并返回二维码 PNG；
#   4. 「记账模式」预设没有 broken（DSH 升级改名插件行时这里最先失败），
#      并且预设内容仍包含 dsh-yimu-bill/tools。
#
# SYNC_PRESET=1 时，第 4 步失败会尝试自动修复：用镜像自带的 standard 预设
# 重新生成插件里的 plugins 列表（scripts/preset-sync.mjs --write），重启后
# 重新验证；通过则把修好的 cordis.patch.yml 落到 SYNC_OUT 并输出
# preset_synced=1（供 workflow 开 PR）。修不好就让本脚本失败。
#
# 用法（CI 与本地一致）：
#   IMAGE=ghcr.io/meixu6693/dsh:0.2.3-alpha.4 \
#   PLUGIN_TARBALL=./dsh-yimu-bill-0.2.6.tgz \
#   bash scripts/test-image-compat.sh
#
# 可选：PORT（默认 18080）、DSH_TEST_PASSWORD（默认仅用于本容器的临时密码）、
# EXPECTED_DSH_VERSION（断言镜像内的 DSH 版本）、SYNC_PRESET、SYNC_OUT。
# 脚本会创建并删除一个一次性容器；失败时保留容器日志到 stdout 后退出 1。
set -Eeuo pipefail

IMAGE="${IMAGE:?set IMAGE to a released dsh user image, e.g. ghcr.io/meixu6693/dsh:0.2.3-alpha.4}"
PLUGIN_TARBALL="${PLUGIN_TARBALL:?set PLUGIN_TARBALL to the npm pack output of this repository}"
PORT="${PORT:-18080}"
PASSWORD="${DSH_TEST_PASSWORD:-compat-test-password}"
EXPECTED_DSH_VERSION="${EXPECTED_DSH_VERSION:-}"
SYNC_PRESET="${SYNC_PRESET:-0}"
SYNC_OUT="${SYNC_OUT:-}"
NAME="dsh-yimu-compat-$$"
WORKDIR="$(mktemp -d)"
FAILURES=0
PRESET_FAILURES=0
PRESET_SYNCED=0

cleanup() {
  docker rm --force "${NAME}" >/dev/null 2>&1 || true
  # The container hands /data and /workspace to its own uid, which may not be ours.
  rm -rf "${WORKDIR}" 2>/dev/null || sudo rm -rf "${WORKDIR}" 2>/dev/null || true
}
trap cleanup EXIT

pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
preset_fail() { printf 'FAIL %s\n' "$*"; PRESET_FAILURES=$((PRESET_FAILURES + 1)); }
note() { printf '     %s\n' "$*"; }

# GitHub Actions 里把结论写进 run summary；本地运行时 /dev/null。
summary() { printf '%s\n' "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

if [[ ! -f "${PLUGIN_TARBALL}" ]]; then
  printf 'plugin tarball not found: %s\n' "${PLUGIN_TARBALL}" >&2
  exit 2
fi

mkdir -p "${WORKDIR}/data" "${WORKDIR}/workspace"

printf 'starting %s\n' "${IMAGE}"
docker run --detach --name "${NAME}" \
  --env 'ALLOWED_CLIENTS=127.0.0.1,172.16.0.0/12' \
  --env "DSH_PASSWORD=${PASSWORD}" \
  --publish "127.0.0.1:${PORT}:8080" \
  --security-opt seccomp=unconfined \
  --security-opt systempaths=unconfined \
  --volume "${WORKDIR}/data:/data" \
  --volume "${WORKDIR}/workspace:/workspace" \
  "${IMAGE}" >/dev/null

wait_health() {
  local attempt
  for attempt in $(seq 1 90); do
    if curl --silent --fail --max-time 3 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "${NAME}" 2>/dev/null)" != "true" ]]; then
      printf 'container exited before /healthz answered\n'
      docker logs "${NAME}" || true
      return 1
    fi
    sleep 2
  done
  printf '/healthz never answered on port %s\n' "${PORT}"
  docker logs "${NAME}" || true
  return 1
}

if wait_health; then
  pass '/healthz answers before the plugin is installed'
else
  fail 'the image did not become healthy'
  exit 1
fi

# ---- 镜像身份：发版跟踪的断言点 -------------------------------------------
read_version_file() {
  docker exec "${NAME}" sh -c 'sed -n "s/^DSH_VERSION=//p" /etc/dsh-version' 2>/dev/null || true
}
IMAGE_DSH_VERSION="$(read_version_file)"
IMAGE_REVISION="$(docker exec "${NAME}" sh -c 'sed -n "s/^DSH_REVISION=//p" /etc/dsh-version' 2>/dev/null || true)"
printf 'image dsh=%s revision=%s\n' "${IMAGE_DSH_VERSION:-unknown}" "${IMAGE_REVISION:-unknown}"
summary "### image"
summary ""
summary "- image: \`${IMAGE}\`"
summary "- dsh: \`${IMAGE_DSH_VERSION:-unknown}\`, revision: \`${IMAGE_REVISION:-unknown}\`"
if [[ -n "${EXPECTED_DSH_VERSION}" ]]; then
  if [[ "${IMAGE_DSH_VERSION}" == "${EXPECTED_DSH_VERSION}" ]]; then
    pass "the image really ships DSH ${EXPECTED_DSH_VERSION}"
  else
    fail "the image ships DSH '${IMAGE_DSH_VERSION:-unknown}', the dsh-docker release promised ${EXPECTED_DSH_VERSION}"
  fi
fi

# ---- 安装插件 --------------------------------------------------------------
# 以镜像自身运行 DSH 的用户安装，避免把 profile 文件写成 root 所有。
docker cp "${PLUGIN_TARBALL}" "${NAME}:/tmp/dsh-yimu-bill.tgz" >/dev/null
if docker exec --user 1000:1000 "${NAME}" \
  dsh plugin --profile web add /tmp/dsh-yimu-bill.tgz; then
  pass 'dsh plugin add installs the packed plugin into the image profile'
else
  fail 'dsh plugin add failed inside the image'
  docker logs "${NAME}" || true
  exit 1
fi

if docker exec --user 1000:1000 "${NAME}" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const profile = JSON.parse(readFileSync("/data/dsh/profiles/web/package.json", "utf8"));
  const dependency = Boolean(profile.dependencies?.["dsh-yimu-bill"]);
  const bundle = Array.isArray(profile.dsh?.profile?.bundles) && profile.dsh.profile.bundles.includes("dsh-yimu-bill");
  if (!dependency || !bundle) {
    throw new Error(`dependency=${dependency} bundle=${bundle}`);
  }
  console.log("profile carries dsh-yimu-bill as dependency and bundle");
'; then
  pass 'the profile registers the plugin as a bundle'
else
  fail 'the installed plugin is missing from the profile dependencies or bundles'
  exit 1
fi

# profile 的 bundle 在进程启动时扫描；重启后新插件才会挂到 DSH Web 上。
docker restart "${NAME}" >/dev/null
if wait_health; then
  pass '/healthz answers after the plugin is loaded'
else
  fail 'the image did not become healthy after installing the plugin'
  exit 1
fi

JAR="${WORKDIR}/cookies.txt"

bootstrap_session() {
  local root_headers="${WORKDIR}/root.headers"
  local root_code
  rm -f "${JAR}"
  root_code="$(curl --silent --show-error --user "dsh:${PASSWORD}" --cookie-jar "${JAR}" \
    --dump-header "${root_headers}" --output /dev/null --write-out '%{http_code}' \
    --max-time 5 "http://127.0.0.1:${PORT}/" || true)"
  if [[ "${root_code}" == "303" ]]; then
    pass 'the password gate bootstraps a DSH session (303)'
  else
    fail "the password gate answered ${root_code:-nothing}, expected 303"
    return 1
  fi
  if grep --quiet --ignore-case --extended-regexp '^set-cookie: *dsh-auth-' "${root_headers}"; then
    pass 'the bootstrap minted a dsh-auth cookie'
  else
    fail 'no dsh-auth cookie was minted'
    return 1
  fi
  return 0
}

# POST /api/<endpoint>：DSH 的浏览器 RPC 通道（cookie 鉴权 + JSON 信封）。
api_post() {
  local endpoint="$1" body="$2" output="$3"
  curl --silent --show-error --cookie "${JAR}" \
    --header 'content-type: application/json' --data "${body}" \
    --output "${output}" --write-out '%{http_code}' --max-time 15 \
    "http://127.0.0.1:${PORT}/api/${endpoint}" || true
}

check_status_endpoint() {
  local code
  code="$(curl --silent --show-error --cookie "${JAR}" --output "${WORKDIR}/status.json" \
    --write-out '%{http_code}' --max-time 10 "http://127.0.0.1:${PORT}/api/yimu-bill/status" || true)"
  if [[ "${code}" == "200" ]] && grep --quiet '"ok":true' "${WORKDIR}/status.json"; then
    pass '/api/yimu-bill/status is served by the plugin (200 ok)'
  else
    fail "/api/yimu-bill/status answered ${code:-nothing}: $(head -c 300 "${WORKDIR}/status.json" 2>/dev/null || true)"
  fi
  if grep --quiet '"configured":' "${WORKDIR}/status.json"; then
    pass 'the status payload carries the login state'
  else
    fail 'the status payload does not look like the plugin response'
  fi
}

check_login_endpoint() {
  local code
  code="$(curl --silent --show-error --cookie "${JAR}" \
    --header 'content-type: application/json' --data '{}' \
    --output "${WORKDIR}/login.json" --write-out '%{http_code}' --max-time 30 \
    "http://127.0.0.1:${PORT}/api/yimu-bill/login/start" || true)"
  if [[ "${code}" == "200" ]]; then
    pass '/api/yimu-bill/login/start answered 200'
  else
    fail "/api/yimu-bill/login/start answered ${code:-nothing}: $(head -c 300 "${WORKDIR}/login.json" 2>/dev/null || true)"
  fi
  if grep --quiet '"sessionId":"' "${WORKDIR}/login.json" && grep --quiet '"qr":"data:image/png;base64,' "${WORKDIR}/login.json"; then
    pass 'the live scan-login API returned a session and a QR PNG'
  else
    fail 'the live scan-login response is missing sessionId or qr PNG'
  fi
}

# 「记账模式」是否真的能用：读 DSH 的 preset roster，broken 为空才算可用。
# 这是 Web 菜单里的同一判据（客户端把 broken 的预设直接过滤掉）。
check_preset_endpoint() {
  local code broken
  code="$(api_post 'agentPresets/list' \
    '{"type":"client-request","rpcId":"compat-presets","method":"agentPresets/list","payload":{"args":{}}}' \
    "${WORKDIR}/presets.json")"
  if [[ "${code}" != "200" ]]; then
    preset_fail "agentPresets/list answered ${code:-nothing}: $(head -c 300 "${WORKDIR}/presets.json" 2>/dev/null || true)"
    return 1
  fi
  broken="$(node -e '
    const fs = require("node:fs");
    const response = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const presets = response?.result?.value?.presets;
    if (!Array.isArray(presets)) { console.log("roster-missing"); process.exit(0) }
    const preset = presets.find((entry) => entry.id === "yimu-bill");
    if (preset === undefined) { console.log("preset-missing"); process.exit(0) }
    if (typeof preset.broken === "string" && preset.broken !== "") { console.log("broken: " + preset.broken); process.exit(0) }
    console.log(preset.name === "记账模式" ? "ok" : "name: " + String(preset.name));
  ' "${WORKDIR}/presets.json")"
  case "${broken}" in
    ok)
      pass 'the 记账模式 preset composes on this DSH (no broken reason)'
      return 0
      ;;
    *)
      preset_fail "the 记账模式 preset cannot compose: ${broken}"
      return 1
      ;;
  esac
}

check_preset_content() {
  local code
  code="$(api_post 'agentPresets/read' \
    '{"type":"client-request","rpcId":"compat-preset-read","method":"agentPresets/read","payload":{"args":{"agentPreset":"yimu-bill"}}}' \
    "${WORKDIR}/preset-read.json")"
  if [[ "${code}" != "200" ]]; then
    preset_fail "agentPresets/read answered ${code:-nothing}"
    return 1
  fi
  if node -e '
    const fs = require("node:fs");
    const response = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const content = response?.result?.value?.content;
    if (typeof content !== "string") { console.error("no content"); process.exit(1) }
    if (!content.includes("dsh-yimu-bill/tools")) { console.error("missing dsh-yimu-bill/tools row"); process.exit(1) }
    if (!content.includes("toolPrefix: yimu_")) { console.error("missing toolPrefix: yimu_"); process.exit(1) }
  ' "${WORKDIR}/preset-read.json"; then
    pass 'the preset still carries the yimu-bill-tools row (toolPrefix yimu_)'
    return 0
  fi
  preset_fail 'the composed preset dropped dsh-yimu-bill/tools or its toolPrefix'
  return 1
}

# ---- 静态判据：预设引用的每个插件在镜像里都必须能解析 ----------------------
CONTAINER_DSH_HOME=""
CONTAINER_INSTALL_ROOT=""
CONTAINER_PLUGIN_DIR=""

resolve_container_paths() {
  if [[ -n "${CONTAINER_PLUGIN_DIR}" ]]; then
    return 0
  fi
  CONTAINER_DSH_HOME="$(docker exec "${NAME}" sh -c 'printf %s "${DSH_HOME:-/data/dsh}"')"
  local install_dir
  install_dir="$(docker exec "${NAME}" sh -c 'printf %s "${DSH_INSTALL_DIR:-/app}"')"
  case "${install_dir}" in
    */node_modules/*) CONTAINER_INSTALL_ROOT="${install_dir%%/node_modules/*}" ;;
    *) CONTAINER_INSTALL_ROOT="${install_dir}" ;;
  esac
  CONTAINER_PLUGIN_DIR="$(docker exec "${NAME}" node --input-type=module -e "
    import { createRequire } from 'node:module';
    import { dirname } from 'node:path';
    const require = createRequire('${CONTAINER_DSH_HOME}/profiles/web/package.json');
    console.log(dirname(require.resolve('dsh-yimu-bill/package.json')));
  " 2>/dev/null || true)"
  [[ -n "${CONTAINER_PLUGIN_DIR}" ]]
}

# 每行插件名都要能在镜像里解析到：DSH 改名插件行时，最先在这里红，
# 并且能直接点出是哪个包。
check_preset_rows() {
  if ! resolve_container_paths; then
    preset_fail 'cannot locate the installed dsh-yimu-bill package inside the image'
    return 1
  fi
  docker cp scripts/preset-sync.mjs "${NAME}:/tmp/preset-sync.mjs" >/dev/null
  if docker exec "${NAME}" node /tmp/preset-sync.mjs --verify \
      --file "${CONTAINER_PLUGIN_DIR}/cordis.patch.yml" \
      --resolve-from "${CONTAINER_DSH_HOME}/profiles/web" \
      --resolve-from "${CONTAINER_INSTALL_ROOT}"; then
    pass 'every 记账模式 preset row resolves inside the image'
    return 0
  fi
  preset_fail 'the 记账模式 preset references plugins that this DSH does not ship (see the rows above)'
  return 1
}

# ---- 自动修复：用镜像自带的 standard 预设重新生成记账模式 ------------------
sync_preset_in_container() {
  if ! resolve_container_paths; then
    preset_fail 'cannot locate the installed dsh-yimu-bill package inside the image'
    return 1
  fi
  note "installed plugin: ${CONTAINER_PLUGIN_DIR}"
  docker cp scripts/preset-sync.mjs "${NAME}:/tmp/preset-sync.mjs" >/dev/null
  if ! docker exec "${NAME}" node /tmp/preset-sync.mjs --write \
      --file "${CONTAINER_PLUGIN_DIR}/cordis.patch.yml" --base "${CONTAINER_INSTALL_ROOT}"; then
    preset_fail 'preset-sync could not regenerate the preset inside the image'
    return 1
  fi
  return 0
}

# 只有复验通过后才把修好的文件取出来，避免把没验证过的内容写回仓库。
export_synced_preset() {
  if [[ -z "${SYNC_OUT}" ]]; then
    return 0
  fi
  docker cp "${NAME}:${CONTAINER_PLUGIN_DIR}/cordis.patch.yml" "${SYNC_OUT}" >/dev/null
  note "synced preset saved to ${SYNC_OUT}"
}

if ! bootstrap_session; then
  docker logs "${NAME}" || true
  exit 1
fi
check_status_endpoint
check_login_endpoint
PRESET_OK=1
check_preset_rows || PRESET_OK=0
check_preset_endpoint || PRESET_OK=0
if [[ "${PRESET_OK}" == 1 ]]; then
  check_preset_content || PRESET_OK=0
fi

if [[ "${PRESET_OK}" != 1 && "${SYNC_PRESET}" == 1 ]]; then
  printf '\n记账模式挂了，尝试用镜像自带的 standard 预设自动修复\n'
  summary ""
  summary "### 自动修复"
  summary ""
  if sync_preset_in_container; then
    docker restart "${NAME}" >/dev/null
    if wait_health && bootstrap_session; then
      # 修复后重新跑一遍全部检查；以重启后的结果作为最终结论。
      FAILURES=0
      PRESET_FAILURES=0
      check_status_endpoint
      check_login_endpoint
      PRESET_OK=1
      check_preset_rows || PRESET_OK=0
      check_preset_endpoint || PRESET_OK=0
      if [[ "${PRESET_OK}" == 1 ]]; then
        check_preset_content || PRESET_OK=0
      fi
    else
      preset_fail 'the image did not come back after the preset repair'
    fi
    if [[ "${PRESET_OK}" == 1 ]]; then
      PRESET_SYNCED=1
      pass 'the regenerated preset composes after a restart (auto-fix verified)'
      export_synced_preset
      summary '- 结果：自动修复后通过，workflow 会把新的 cordis.patch.yml 开成 ci/preset-sync-* PR'
    else
      summary '- 结果：自动修复没有成功，需要人工跟进'
    fi
  fi
fi

if [[ "${PRESET_SYNCED}" == 1 ]]; then
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'preset_synced=1\n' >> "${GITHUB_OUTPUT}"
  fi
  # 已经验证通过的自动修复不再算失败。
  PRESET_FAILURES=0
fi

if [[ "${PRESET_FAILURES}" -ne 0 ]]; then
  FAILURES=$((FAILURES + PRESET_FAILURES))
  summary ""
  summary "### 记账模式"
  summary ""
  summary "预设无法组装：见上面的 \`broken\` 原因（DSH 升级改名插件行时会出现）。"
fi

if [[ "${FAILURES}" -ne 0 ]]; then
  printf '\n%s check(s) failed; container log follows\n' "${FAILURES}"
  docker logs "${NAME}" || true
  exit 1
fi

printf '\nimage %s (dsh %s, revision %s) is compatible with the packed plugin\n' \
  "${IMAGE}" "${IMAGE_DSH_VERSION:-unknown}" "${IMAGE_REVISION:-unknown}"
summary ""
if [[ "${PRESET_SYNCED}" == 1 ]]; then
  summary "结论：记账模式在 \`${IMAGE}\` 上可用（预设已自动重新生成）。"
else
  summary "结论：记账模式在 \`${IMAGE}\` 上可用。"
fi
