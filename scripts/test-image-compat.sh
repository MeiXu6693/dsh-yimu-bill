#!/usr/bin/env bash
#
# 在真实的 dsh-docker 发布镜像里验证本插件：
#   1. 打包产物能通过 `dsh plugin add` 装进 profile，并自动登记为 bundle；
#   2. 重启后插件随 profile 加载，`/api/yimu-bill/status` 可以应答；
#   3. 「扫码登录」端点能真实连到一木云端并返回二维码 PNG；
#   4. 安装后的包仍导出“一木记账”标题，且补丁只有主插件行、没有旧模式。
#
# 记账工具由主插件在宿主作用域直接注册，不再复制内置 Agent 预设；工具映射
# 和登录态生命周期由仓库单测覆盖，这里验证真实镜像中的加载与登录入口。
#
# 用法（CI 与本地一致）：
#   IMAGE=ghcr.io/meixu6693/dsh:0.2.3-alpha.4 \
#   PLUGIN_TARBALL=./dsh-yimu-bill-0.2.6.tgz \
#   bash scripts/test-image-compat.sh
#
# 可选：PORT（默认 18080）、DSH_TEST_PASSWORD（默认仅用于本容器的临时密码）、
# EXPECTED_DSH_VERSION（断言镜像内的 DSH 版本）。
# 脚本会创建并删除一个一次性容器；失败时保留容器日志到 stdout 后退出 1。
set -Eeuo pipefail

IMAGE="${IMAGE:?set IMAGE to a released dsh user image, e.g. ghcr.io/meixu6693/dsh:0.2.3-alpha.4}"
PLUGIN_TARBALL="${PLUGIN_TARBALL:?set PLUGIN_TARBALL to the pnpm pack output of this repository}"
PORT="${PORT:-18080}"
PASSWORD="${DSH_TEST_PASSWORD:-compat-test-password}"
EXPECTED_DSH_VERSION="${EXPECTED_DSH_VERSION:-}"
NAME="dsh-yimu-compat-$$"
WORKDIR="$(mktemp -d)"
FAILURES=0

cleanup() {
  docker rm --force "${NAME}" >/dev/null 2>&1 || true
  # The container hands /data and /workspace to its own uid, which may not be ours.
  rm -rf "${WORKDIR}" 2>/dev/null || sudo rm -rf "${WORKDIR}" 2>/dev/null || true
}
trap cleanup EXIT

pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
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

# 安装后的发布资源与补丁必须仍然只描述一木记账主插件。真实渲染由 Web 验证
# 和发布元数据单测覆盖；这里从镜像内的安装目录读取实际落盘文件。
check_installed_plugin() {
  local plugin_dir dsh_home
  dsh_home="$(docker exec "${NAME}" sh -c 'printf %s "${DSH_HOME:-/data/dsh}"')"
  plugin_dir="$(docker exec "${NAME}" node --input-type=module -e "
    import { createRequire } from 'node:module';
    import { dirname } from 'node:path';
    const require = createRequire('${dsh_home}/profiles/web/package.json');
    console.log(dirname(require.resolve('dsh-yimu-bill/package.json')));
  " 2>/dev/null || true)"
  if [[ -z "${plugin_dir}" ]]; then
    fail 'cannot locate the installed dsh-yimu-bill package inside the image'
    return
  fi
  if docker exec "${NAME}" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const root = process.argv[1];
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.exports?.["./locale/*.json"] !== "./locale/*.json") throw new Error("missing locale export");
    if (!pkg.files?.includes("locale/*.json")) throw new Error("missing locale in files");
    for (const lang of ["zh", "en"]) {
      const locale = JSON.parse(readFileSync(join(root, "locale", lang + ".json"), "utf8"));
      if (locale.meta?.title !== "一木记账") throw new Error(lang + " title is not 一木记账");
    }
    console.log("installed package exposes the 一木记账 title in zh and en");
  ' "${plugin_dir}"; then
    pass 'the installed bundle exposes the 一木记账 title in both locales'
  else
    fail 'the installed bundle is missing the 一木记账 title or locale exports'
  fi
  if docker exec "${NAME}" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const patch = readFileSync(join(process.argv[1], "cordis.patch.yml"), "utf8");
    const ids = [...patch.matchAll(/^\s*- id:\s*(\S+)\s*$/gm)].map((match) => match[1]);
    if (ids.length !== 1 || ids[0] !== "yimu-bill") throw new Error("unexpected bundle rows: " + ids.join(","));
    if (/preset-yimu-bill|dsh-yimu-bill\/tools/.test(patch)) throw new Error("legacy mode or tool row remains");
    console.log("bundle carries only the yimu-bill host row");
  ' "${plugin_dir}"; then
    pass 'the installed bundle has no legacy accounting-mode or tool row'
  else
    fail 'the installed bundle still declares a legacy mode or an extra tool row'
  fi
}

if ! bootstrap_session; then
  docker logs "${NAME}" || true
  exit 1
fi
check_status_endpoint
check_login_endpoint
check_installed_plugin

if [[ "${FAILURES}" -ne 0 ]]; then
  printf '\n%s check(s) failed; container log follows\n' "${FAILURES}"
  docker logs "${NAME}" || true
  exit 1
fi

printf '\nimage %s (dsh %s, revision %s) is compatible with the packed plugin\n' \
  "${IMAGE}" "${IMAGE_DSH_VERSION:-unknown}" "${IMAGE_REVISION:-unknown}"
summary ""
summary "结论：一木记账主插件在 \`${IMAGE}\` 上可加载，登录接口、标题与发布文件检查通过。"
