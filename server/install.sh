#!/usr/bin/env bash
# RidgeRiceTalk 一键引导安装脚本（Linux/macOS）
# 探测基础工具 → 克隆仓库 → 转交 server/scripts/deploy-embedded.sh 完成部署
# ---------------------------------------------------------------
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/WuChangDM/RiceTalk-Server/main/install.sh | bash
#   bash install.sh                          # 自动探测公网 IP
#   sudo bash install.sh --public-address http://YOUR_IP:8080

set -euo pipefail

REPO_URL="${RRT_REPO_URL:-https://github.com/WuChangDM/RidgeRiceTalk.git}"
CLONE_DIR="ridgericetalk-src"

# 1. 基础工具探测（缺则给「可直接复制」的发行版安装命令，直接中止）
# DES-20261205-01 S4（实跑 A 轮：2026-12-03 阿里云 Alibaba Cloud Linux 3 默认镜像无 git，
# 新手在第一秒即报「缺少 git」退出，且提示只给了 Debian/RHEL 两族包名）。
# 设计取舍：本引导脚本**不自动安装系统包**——它是 curl|bash 管道里执行的第一段代码，
# 在用户机器上静默 apt/dnf install 是比报错更大的行为变更（非 root 下还会卡在看不见的
# sudo 密码提示上）。这里把「下一步该敲什么」按发行版族写成一条可复制的命令。
# （编译工具链等依赖的自动安装在 deploy-embedded.sh 内完成，那是脚本的既有行为。）
# 发行版归族与 lib/os.sh 的 rrt_pkg_manager 同口径（apt / dnf / apk）；与能力层保持同步。
_rrt_pkg_manager() {
    if command -v apt-get >/dev/null 2>&1; then printf 'apt'
    elif command -v dnf >/dev/null 2>&1; then printf 'dnf'
    elif command -v yum >/dev/null 2>&1; then printf 'yum'
    elif command -v apk >/dev/null 2>&1; then printf 'apk'
    else printf 'unknown'; fi
}
_RRT_PM="$(_rrt_pkg_manager)"
# 复审 SH-6：_RRT_SUDO 必须在**每个**分支都有定义。此前 apk 与未知发行版两个分支不赋值，
# set -u 下 L51 读取时报 `_RRT_SUDO: unbound variable` —— 发生在提示已打印、exit 1 之后，
# 不影响结果，但给新手的正确提示后面跟了一行刺眼的报错。
_RRT_SUDO=""
_RRT_NEEDS_SUDO_HINT=false
case "$_RRT_PM" in
    apt) _RRT_SUDO="$(command -v sudo >/dev/null 2>&1 && printf 'sudo ' || true)"
         _rrt_install_hint() { printf '%sapt-get install -y %s' "$_RRT_SUDO" "$*"; } ;;
    dnf|yum)
         _RRT_SUDO="$(command -v sudo >/dev/null 2>&1 && printf 'sudo ' || true)"
         _rrt_install_hint() { printf '%s%s install -y %s' "$_RRT_SUDO" "$_RRT_PM" "$*"; } ;;
    apk) # apk add 需要 root：非 root 且有 sudo 时同样要 sudo（此前这一族的提示不带 sudo）
         _RRT_SUDO="$(command -v sudo >/dev/null 2>&1 && printf 'sudo ' || true)"
         _rrt_install_hint() { printf '%sapk add --no-cache %s' "$_RRT_SUDO" "$*"; } ;;
    *)   _rrt_install_hint() { printf '# 未识别的包管理器，请手动安装: %s' "$*"; }
         _RRT_NEEDS_SUDO_HINT=true ;;
esac
_MISSING=()
for tool in git tar; do
    command -v "$tool" &>/dev/null || _MISSING+=("$tool")
done
# 自查 R-0：curl 不是硬依赖。本引导脚本自身不使用 curl；deploy-embedded.sh 的下载点
# （Go 发行包、健康检查等）均为 curl 优先、wget 回退。用户完全可以经
# `wget -qO- …/install.sh | bash` 进来 —— 那种机器上把 curl 报成「缺少基础工具」是误报。
# 所以这里只要求「curl 与 wget 至少有一个」；两个都没有才拦，并明说任装其一。
_NO_FETCHER=false
if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    _NO_FETCHER=true
fi
if [[ "${#_MISSING[@]}" -gt 0 || "$_NO_FETCHER" == true ]]; then
    if [[ "${#_MISSING[@]}" -gt 0 ]]; then
        echo "[FAIL] 缺少基础工具: ${_MISSING[*]}" >&2
    else
        echo "[FAIL] 缺少下载工具: curl 或 wget（二者有其一即可）" >&2
    fi
    echo "" >&2
    echo "请先执行下面这一行（按你的系统已选好包管理器），装好后重新运行刚才的部署命令：" >&2
    echo "" >&2
    if [[ "$_NO_FETCHER" == true ]]; then
        # 二选一：给 curl（各发行版都有同名包）；括号里说明 wget 也行
        echo "    $(_rrt_install_hint "${_MISSING[@]}" curl)" >&2
        if [[ "${#_MISSING[@]}" -eq 0 ]]; then
            echo "    （装 wget 也可以：把上面的 curl 换成 wget 即可）" >&2
        fi
    else
        echo "    $(_rrt_install_hint "${_MISSING[@]}")" >&2
    fi
    echo "" >&2
    # 「非 root 需要 sudo」提示：对 apt/dnf/apk（提示里已带 sudo）才有意义
    if [[ "$_RRT_NEEDS_SUDO_HINT" == false && "$(id -u)" != "0" ]]; then
        echo "（非 root 需要 sudo；若提示无权限请联系服务器管理员）" >&2
    fi
    exit 1
fi

# 2. 非 root 提示（DES-20261205-01 S6 / 审计 E-6）：默认部署目录 /opt/ridgericetalk 需要
#    root 写权限。deploy-embedded.sh 现自带提权处理（免密 sudo 可用则自动以 root 重跑，
#    否则打印一条可复制的 sudo 命令），这里只做预告，避免新手在克隆完成后才第一次听到要提权。
if [[ "$(id -u)" != "0" ]]; then
    echo "[INFO] 当前非 root：部署脚本会在需要时自动以 root 运行（免密 sudo 可用时），否则会打印一条 sudo 命令请复制重跑"
fi

# 3. 防嵌套：当前目录已是本仓库（存在 server/scripts/deploy-embedded.sh）则直接转交
if [[ -f "server/scripts/deploy-embedded.sh" ]]; then
    echo "[INFO] 当前目录已是 RidgeRiceTalk 仓库，跳过克隆，直接执行部署脚本"
    exec bash server/scripts/deploy-embedded.sh "$@"
fi

# 4. 克隆（浅克隆只取最新提交）→ 进入部署脚本目录 → 参数全部透传
rm -rf "$CLONE_DIR"
git clone --depth 1 "$REPO_URL" "$CLONE_DIR"
# 两种仓库布局：服务器单独仓库（clone/server/scripts）与 RidgeRiceTalk monorepo
# （clone/server/server/scripts）。统一 cd 到“服务端仓库根”（含 migrations/livekit）。
cd "$CLONE_DIR"
if [[ -f "server/scripts/deploy-embedded.sh" ]]; then
    exec bash server/scripts/deploy-embedded.sh "$@"
fi
cd "$CLONE_DIR/server"
exec bash server/scripts/deploy-embedded.sh "$@"
