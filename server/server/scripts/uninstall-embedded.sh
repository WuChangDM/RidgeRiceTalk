#!/usr/bin/env bash
# RidgeRiceTalk embedded 部署卸载脚本（DES-20261205-01 S6 / 审计 E-4）
# ---------------------------------------------------------------
# 用途：撤销 server/scripts/deploy-embedded.sh 在本机留下的全部痕迹：
#   ① 运行中的服务进程（nohup 启动的 server/ridgericetalk）、其子进程 LiveKit、
#      以及 easytier-core hub 节点；
#   ② /etc/logrotate.d/ridgericetalk（部署脚本在 root 下安装的日志轮转规则）；
#   ③ 部署目录（默认 /opt/ridgericetalk，含数据库与上传文件 —— **默认保留**，需确认）。
#
# 不做的事（刻意）：
#   - 不卸载系统依赖（go/node/gcc/opus 等）：它们可能被其它软件共用，
#     卸载脚本不应替用户做这种决定。需要时按收尾打印的命令手动处理。
#   - 不碰 systemd 部署（那是 uninstall-baremetal.sh 的职责）。
#
# 停进程纪律（CLEAN-GUARD，与 kill-server.sh 一致）：
#   只按「明确 PID（且可执行文件核实为本部署的二进制）」或「可执行文件绝对路径精确匹配」
#   停进程；绝不按进程名/镜像名匹配。pid 文件内容不可信，须核实 /proc/<pid>/exe。
#
# 用法：
#   bash uninstall-embedded.sh                 # 交互：逐项确认
#   bash uninstall-embedded.sh --yes           # 全部采用默认选择（保留数据），不询问
#   bash uninstall-embedded.sh --purge         # 非交互：连部署目录一起删（危险，慎用）
#   bash uninstall-embedded.sh --deploy-dir /path   # 非默认部署目录
set -euo pipefail

# ---------- 颜色与日志 ----------
C_RESET='\033[0m'; C_RED='\033[91m'; C_GREEN='\033[92m'
C_YELLOW='\033[93m'; C_CYAN='\033[96m'; C_WHITE='\033[97m'; C_MAGENTA='\033[95m'
ok()   { echo -e "  ${C_GREEN}[OK]${C_RESET} $1"; }
warn() { echo -e "  ${C_YELLOW}[WARN]${C_RESET} $1"; }
info() { echo -e "  ${C_CYAN}[INFO]${C_RESET} $1"; }
fail() { echo -e "  ${C_RED}[FAIL]${C_RESET} $1"; }
banner() {
    echo -e "\n${C_MAGENTA}========================================${C_RESET}"
    echo -e "${C_MAGENTA}  $1${C_RESET}"
    echo -e "${C_MAGENTA}========================================${C_RESET}"
}

# ---------- 参数 ----------
DEPLOY_DIR="${DEPLOY_DIR:-/opt/ridgericetalk}"
ASSUME_YES=false
PURGE=false
while [[ $# -gt 0 ]]; do
    case "$1" in
        --deploy-dir) DEPLOY_DIR="${2:?--deploy-dir 需要路径}"; shift 2 ;;
        --yes|-y)     ASSUME_YES=true; shift ;;
        --purge)      PURGE=true; ASSUME_YES=true; shift ;;
        # 按内容定位而非硬编码行号：打印文件头注释块（到第一条非 # 行为止），
        # 头注释增删时 --help 不会越界把代码行也打出来。
        -h|--help)    awk 'NR>1 && !/^#/ {exit} NR>1 {print}' "${BASH_SOURCE[0]}"; exit 0 ;;
        *) fail "未知参数: $1"; exit 2 ;;
    esac
done
# 复审 SH-8：规范化部署目录。`--deploy-dir /opt/ridgericetalk/`（tab 补全的常见形态）或
# `/opt//ridgericetalk` 会让下方所有路径带 `//`：文件系统的 -f/-d 检查照样通过（内核折叠
# 重复斜杠），但与 /proc/<pid>/exe 的规范化路径做字符串比较**恒不等** → 进程全部漏杀 →
# 报「没有发现运行中的进程」后删目录。相对路径同理（`--deploy-dir rrt` 与 `/proc` 里的绝对
# 路径比不上）。这里统一成「绝对路径 + 无尾斜杠」；目录尚不存在时 readlink -f 不输出，
# 退化为手工拼接。
# 规范化必须在安全闸之前：闸门靠字符串匹配拦系统目录，`/opt/` 这种带尾斜杠的形态不能漏过。
if _norm="$(readlink -f "$DEPLOY_DIR" 2>/dev/null)" && [[ -n "$_norm" ]]; then
    DEPLOY_DIR="$_norm"
else
    # 没有 readlink，或目录尚不存在：手工规范化 —— 补成绝对路径，再折叠重复斜杠
    [[ "$DEPLOY_DIR" == /* ]] || DEPLOY_DIR="$PWD/${DEPLOY_DIR#./}"
    while [[ "$DEPLOY_DIR" == *//* ]]; do DEPLOY_DIR="${DEPLOY_DIR//\/\//\/}"; done
fi
# 去掉尾斜杠（根目录 `/` 本身除外）
while [[ "$DEPLOY_DIR" == */ && "$DEPLOY_DIR" != "/" ]]; do DEPLOY_DIR="${DEPLOY_DIR%/}"; done
SERVER_DIR="$DEPLOY_DIR/server"
STORAGE_DIR="$SERVER_DIR/storage"
PID_FILE="$STORAGE_DIR/server.pid"
# 复审 SH-3：可执行文件名有两个 —— 在线构建部署产出 `ridgericetalk`，离线包部署
# （install-offline.sh → deploy-embedded.sh --skip-build）产出 `ridgericetalk-server`
# （见 deploy-embedded.sh 的二进制名探测与 H-1 注释）。此前这里只认前者，离线安装后的
# 卸载**必然**找不到进程，却照样打印「卸载完成」并删目录 —— 假卸载。
SERVER_BINS=( "$SERVER_DIR/ridgericetalk" "$SERVER_DIR/ridgericetalk-server" )
SERVER_BIN="${SERVER_BINS[0]}"
LK_BIN="$SERVER_DIR/third_party/livekit/livekit-server"

banner "RidgeRiceTalk embedded 卸载"
info "部署目录: $DEPLOY_DIR"

# 安全闸：拒绝把危险路径当部署目录（与 deploy-embedded.sh Stage 2 同一口径）
case "$DEPLOY_DIR" in
    ""|"/"|"/root"|"/home"|"/etc"|"/usr"|"/var"|"/opt"|"/boot"|"/bin"|"/sbin"|"/lib")
        fail "拒绝把系统目录当作部署目录卸载: '$DEPLOY_DIR'"
        exit 1 ;;
esac
_has_marker=false
for _b in "${SERVER_BINS[@]}"; do [[ -f "$_b" ]] && _has_marker=true; done
[[ "$DEPLOY_DIR" == *ridgericetalk* || "$_has_marker" == true || -f "$PID_FILE" || -d "$SERVER_DIR/webhost" ]] || {
    fail "$DEPLOY_DIR 看起来不像 RidgeRiceTalk 部署目录（无 server/ridgericetalk、无 pid 文件、无 webhost/）"
    info "如确需处理，请用 --deploy-dir 明确指向实际部署目录"
    exit 1
}

# 非交互（stdin 不是终端）且未给 --yes：一律采用默认（保守）选择
INTERACTIVE=true
[[ -t 0 ]] || INTERACTIVE=false
confirm() { # confirm <提示> <默认 yes|no> → 0=是
    local prompt="$1" default="${2:-no}" ans=""
    if [[ "$ASSUME_YES" == true || "$INTERACTIVE" == false ]]; then
        [[ "$default" == yes ]]
        return
    fi
    read -r -p "$prompt $([[ "$default" == yes ]] && echo '[Y/n]' || echo '[y/N]') " ans || ans=""
    ans="${ans:-$default}"
    [[ "$ans" =~ ^[Yy] ]]
}

# ---------- ① 停进程 ----------
echo ""
info "[1/3] 停止服务进程"

# 收集「核实属于本部署」的 PID（CLEAN-GUARD）。
# exe_of <pid> → 打印该 pid 的真实可执行文件路径（取不到则空）。
# 复审 SH-3：/proc/<pid>/exe 的链接目标在二进制被原子换装（重跑部署升级：mv -f
# ridgericetalk.new ridgericetalk）之后会带 ` (deleted)` 后缀 —— 旧 inode 已 unlink 但进程仍在跑。
# readlink -f 会原样保留这个后缀，与部署路径做字符串比较必然不等 → 漏杀。这里剥掉后缀
# 再比较：比较的是**路径**，`(deleted)` 只说明该路径上的文件已被替换。
exe_of() {
    local pid="$1" exe=""
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    if [[ -e "/proc/$pid/exe" ]]; then
        exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)"
        printf '%s\n' "${exe% (deleted)}"
    fi
}
# 归属判定：<exe> 是否为部署目录内已知的服务端二进制（两个名字之一）。
# 只做「路径等于候选之一」的精确比较，不做子串/模式匹配。
is_server_exe() { # is_server_exe <exe path>
    local e="$1" b
    for b in "${SERVER_BINS[@]}"; do [[ -n "$e" && "$e" == "$b" ]] && return 0; done
    return 1
}
# 按可执行文件绝对路径精确匹配收集 PID（Linux：/proc 扫描；macOS：pgrep -f 兜底）
# 排除本脚本自身（$$ 与 $PPID）：-f 会匹配到命令行里带该路径的本脚本。
pids_for_exe() { # pids_for_exe <绝对路径>
    local exe="$1" p=""
    if [[ -d /proc ]]; then
        for d in /proc/[0-9]*; do
            p="${d#/proc/}"
            [[ "$p" == "$$" || "$p" == "$PPID" ]] && continue
            [[ "$(exe_of "$p")" == "$exe" ]] && printf '%s\n' "$p"
        done
    elif command -v pgrep &>/dev/null; then
        while IFS= read -r p; do
            [[ -n "$p" ]] || continue
            [[ "$p" == "$$" || "$p" == "$PPID" ]] && continue
            printf '%s\n' "$p"
        done < <(pgrep -f -- "$exe" 2>/dev/null || true)
    fi
}

TARGET_PIDS=()
UNVERIFIED_PID=""      # pid 文件指向、进程活着、但无法核实归属（见下方 SH-3 处置）
# pid 文件：内容不可信，必须核实可执行文件确为本部署二进制
if [[ -f "$PID_FILE" ]]; then
    _P="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$_P" ]]; then
        _EXE="$(exe_of "$_P" || true)"
        if is_server_exe "$_EXE"; then
            TARGET_PIDS+=("$_P")
        elif kill -0 "$_P" 2>/dev/null; then
            # 复审 SH-3：进程活着但核不了归属。此前只 warn 一句然后继续打印「卸载完成」并删目录 ——
            # 留下一个占着端口、对着已删 inode 继续写的孤儿进程。现在记下来，在停进程阶段
            # 之后**中止卸载**（不删 pid 文件、不动部署目录），让用户先核实。
            UNVERIFIED_PID="$_P"
            warn "pid 文件指向 pid $_P，进程仍在运行，但无法确认它是本部署的服务（可执行文件: ${_EXE:-<读不到>}）"
        fi
    fi
fi
# 主二进制（两个名字）/ LiveKit（仅在部署目录内存在时按路径匹配）
for _b in "${SERVER_BINS[@]}"; do
    [[ -f "$_b" ]] && while IFS= read -r p; do [[ -n "$p" ]] && TARGET_PIDS+=("$p"); done < <(pids_for_exe "$_b")
done
[[ -f "$LK_BIN" ]]     && while IFS= read -r p; do [[ -n "$p" ]] && TARGET_PIDS+=("$p"); done < <(pids_for_exe "$LK_BIN")

if [[ ${#TARGET_PIDS[@]} -gt 0 ]]; then
    # 去重
    if [[ ${#TARGET_PIDS[@]} -gt 1 ]]; then
        mapfile -t TARGET_PIDS < <(printf '%s\n' "${TARGET_PIDS[@]}" | sort -u)
    fi
    info "将停止进程: ${TARGET_PIDS[*]}"
    for p in "${TARGET_PIDS[@]}"; do kill -TERM "$p" 2>/dev/null || true; done
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        _alive=false
        for p in "${TARGET_PIDS[@]}"; do kill -0 "$p" 2>/dev/null && _alive=true; done
        [[ "$_alive" == false ]] && break
        sleep 1
    done
    for p in "${TARGET_PIDS[@]}"; do kill -0 "$p" 2>/dev/null && kill -KILL "$p" 2>/dev/null || true; done
    ok "已停止 ${#TARGET_PIDS[@]} 个进程"
else
    info "没有发现运行中的 RidgeRiceTalk 进程"
fi

# 复审 SH-3：有「活着但核不了归属」的 pid 时，不假装修好了 —— 中止，且不删任何东西。
if [[ -n "$UNVERIFIED_PID" ]]; then
    fail "卸载已中止：pid $UNVERIFIED_PID 仍在运行，但无法确认它是否属于本部署，未停止它"
    info "  为避免留下占端口的孤儿进程，脚本没有删除 pid 文件，也没有改动部署目录"
    info "  请先核实：  ps -fp $UNVERIFIED_PID   cat /proc/$UNVERIFIED_PID/cmdline | tr '\\0' ' '"
    info "  确认是本部署的服务后停止它（按 pid）：  kill $UNVERIFIED_PID   然后重新执行卸载"
    exit 1
fi

# easytier-core hub（命令行含 --network-name ridgericetalk，二进制在 /usr/local/bin，不在部署目录）：
# 按「可执行文件绝对路径 + 命令行含本部署网络名」双重匹配，而不是按进程名。
_ET_BIN="$(command -v easytier-core 2>/dev/null || true)"
[[ -z "$_ET_BIN" && -x /usr/local/bin/easytier-core ]] && _ET_BIN=/usr/local/bin/easytier-core
# 复审 SH-3 同类缺口的收口（探针 tests/probe-uninstall-easytier.sh 先红后绿）：
#   ① command -v 可能返回**相对路径**（PATH 含相对项时）或经符号链接的路径 —— 与
#      /proc/<pid>/exe 的规范化绝对路径做字符串比较恒不等 → hub 节点漏杀。先规范化。
#   ② exe 链接的 " (deleted)" 后缀未剥（easytier 原地升级 = 原子换装）→ 漏杀。
#      与上方主二进制的 exe_of 同一口径：剥后缀再比。
if [[ -n "$_ET_BIN" ]]; then
    _ET_NORM="$(readlink -f "$_ET_BIN" 2>/dev/null || true)"
    [[ -n "$_ET_NORM" ]] && _ET_BIN="$_ET_NORM"
fi
if [[ -n "$_ET_BIN" && -d /proc ]]; then
    for d in /proc/[0-9]*; do
        p="${d#/proc/}"
        [[ -e "$d/exe" ]] || continue
        _ET_EXE="$(readlink -f "$d/exe" 2>/dev/null || true)"
        [[ "${_ET_EXE% (deleted)}" == "$_ET_BIN" ]] || continue
        if tr '\0' ' ' < "$d/cmdline" 2>/dev/null | grep -q -- '--network-name ridgericetalk'; then
            kill -TERM "$p" 2>/dev/null || true
            ok "已停止 easytier-core hub 节点 (pid $p)"
        fi
    done
fi

if [[ -f "$PID_FILE" ]]; then
    rm -f "$PID_FILE"
    ok "已删除 pid 文件"
fi

# ---------- ② logrotate ----------
echo ""
info "[2/3] 移除日志轮转规则"
if [[ -f /etc/logrotate.d/ridgericetalk ]]; then
    if [[ "$(id -u)" != "0" ]]; then
        warn "删除 /etc/logrotate.d/ridgericetalk 需要 root：请手动执行  sudo rm -f /etc/logrotate.d/ridgericetalk"
    else
        rm -f /etc/logrotate.d/ridgericetalk
        ok "已删除 /etc/logrotate.d/ridgericetalk"
    fi
else
    info "无日志轮转规则（未安装或已移除）"
fi

# ---------- ③ 部署目录 ----------
echo ""
info "[3/3] 部署目录"
echo "    $DEPLOY_DIR"
echo "    内含数据库与上传文件：$STORAGE_DIR（删除后**不可恢复**）"
if [[ "$PURGE" == true ]] || confirm "是否删除整个部署目录（含数据库）？" no; then
    if [[ "$DEPLOY_DIR" == "$HOME" || "$DEPLOY_DIR" == "$HOME/" ]]; then
        fail "拒绝删除家目录本身"; exit 1
    fi
    rm -rf -- "$DEPLOY_DIR"
    ok "已删除 $DEPLOY_DIR"
else
    info "已保留 $DEPLOY_DIR（默认）"
    info "日后手动删除：rm -rf $DEPLOY_DIR"
    info "重新部署：进入源码目录执行 deploy-embedded.sh（数据库会被复用）"
fi

banner "卸载完成"
echo ""
info "系统依赖（go / nodejs / gcc / opus-devel 等）未卸载 —— 它们可能被其它软件共用。"
info "如确需卸载，按你的发行版手动处理，例如："
info "  Debian/Ubuntu:  sudo apt-get remove golang-go nodejs build-essential libopus-dev libopusfile-dev"
info "  RHEL 系:        sudo dnf remove golang nodejs gcc make opus-devel opusfile-devel"
info "  手动安装的 Go:  sudo rm -rf /usr/local/go"
echo ""
