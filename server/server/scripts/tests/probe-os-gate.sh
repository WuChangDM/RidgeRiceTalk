#!/usr/bin/env bash
# 回归探针（复审 DOC-1 + SH-11）：deploy-embedded.sh 的「不支持的发行版前置闸门」与
# 「sudo 重跑命令的参数加引号」。
#
# 为什么需要这个探针：闸门依赖的 rrt_pkg_manager / rrt_os_family 只存在于子 shell 里
# （主脚本从未在顶层 source lib/os.sh）。第一版闸门直接在主脚本里调用它们，
# `2>/dev/null || true` 吞掉了 command not found → 探测恒为空 → 闸门**在每一台正常机器上
# 都触发**。bash -n 查不出这种缺陷，只有真跑才知道。
#
# 做法不改被测文件：从真源里按注释锚点把「闸门代码块」原文抽出来，放进一个已定义好
# SCRIPT_DIR / SKIP_BUILD / fail / info 的子 shell 里执行，观察退出码与输出。
# 用法：bash probe-os-gate.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
SCRIPTS_DIR="$(cd "$(dirname "$SRC")" && pwd)"
[[ -f "$SRC" && -f "$SCRIPTS_DIR/lib/os.sh" ]] || { echo "not found: $SRC or lib/os.sh"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# 抽取闸门代码块：从注释锚点行的 `if [[ "$SKIP_BUILD" != "true" ]]; then` 起到其配对的 fi
GATE="$(awk '
    /复审 DOC-1）：不支持的发行版/ { armed=1; next }
    armed && /^if \[\[ "\$SKIP_BUILD" != "true" \]\]; then/ { p=1 }
    p { print; if ($0 == "fi") exit }
' "$SRC")"
[[ -n "$GATE" ]] || { echo "未能从真源抽出闸门代码块（注释锚点变了？）"; exit 2; }
echo "抽出闸门代码块：$(printf '%s\n' "$GATE" | wc -l) 行"
printf '%s' "$GATE" | grep -q 'source "\$SCRIPT_DIR/lib/os.sh"' && ok_ || bad "闸门必须在子 shell 内 source lib/os.sh（否则探测恒为空 → 闸门恒触发）"
printf '%s' "$GATE" | grep -q 'rrt_pkg_manager' || bad "闸门未调用 rrt_pkg_manager"
# 闸门内不得调用任何安装/下载动作
printf '%s' "$GATE" | grep -qE 'rrt_install_sysdeps|rrt_pkg_install|curl |wget |tar ' && bad "闸门代码块里出现了安装/下载动作" || ok_

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-osgate-$$)"; mkdir -p "$W/bin"
# PATH 隔离（G3 的前提是「包管理器不存在」）：PATH 只放 $W/bin。此前写的是
# "$W/bin:/usr/bin:/bin" —— 在 Linux 真机上 /usr/bin 里有**真的 dnf/yum**，G3 的
# 「无包管理器」前提被打破，闸门探测到真 dnf 即放行，G3 全组 18 个断言在真机上红
# （本机 Git Bash 的 /usr/bin 没有 dnf，同样的缺陷在本机是绿的 —— PATH 隔离泄漏
#  是「本机绿、真机红」的典型来源）。但闸门 source 的 os.sh 还要 grep（外部命令），
# 所以把真 grep 以绝对路径包一层放进 $W/bin，随用随建（run() 会清空 $W/bin）。
_REAL_GREP="$(type -P grep)"
BASH_ABS="$(type -P bash)"
[[ -n "$_REAL_GREP" ]] || { echo "找不到 grep，探针无法搭建隔离环境"; exit 2; }
make_grep() {
    printf '#!%s\nexec %s "$@"\n' "$BASH_ABS" "$_REAL_GREP" > "$W/bin/grep"
    chmod +x "$W/bin/grep"
}
make_grep
# run <label> <os-release 内容> <要伪造存在的包管理器,空格分隔|空=都不装> [fake_fn] → rc/输出
#   os-release 内容：真实格式，每行一个 KEY=VALUE（\n 写成 $'\n'）。第一版探针把整份内容写成
#   **一行**（ID=sles ID_LIKE="suse" …），os.sh 用 ^KEY= 逐行匹配，于是 ID 读成
#   「sles ID_LIKE=… PRETTY_NAME=…」、ID_LIKE 读成空 —— 实测 alinux 在那种写法下家族是 unknown。
#   测试输入不忠实于真实系统，得到的 PASS 不能证明发行版识别正确。
#   另外用 FAKE_FN=1 模拟「主脚本里残留同名包装函数」的环境，闸门探测不得被其干扰。
run() {
    local label="$1" osrel="$2" pkms="$3" fake_fn="${4:-0}" want_fam="${5:-}" rc=0 out=""
    printf '%s\n' "$osrel" > "$W/os-release"
    rm -f "$W"/bin/*; make_grep
    local p; for p in $pkms; do printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/$p"; chmod +x "$W/bin/$p"; done
    # 识别断言：用与闸门**完全相同**的加载方式（子 shell 内 source os.sh + 同一份 os-release）
    # 单独读一次家族。「放行」只有同时识别出正确家族才算数 —— 否则放行只证明了
    # 「有包管理器二进制」，与发行版识别无关（第一版探针的盲区）。
    LAST_FAM="$( RRT_OS_RELEASE_FILE="$W/os-release" bash -c 'source "$1"; rrt_os_family' _ "$SCRIPTS_DIR/lib/os.sh" 2>/dev/null )"
    out="$( (
        export PATH="$W/bin" RRT_OS_RELEASE_FILE="$W/os-release"
        SCRIPT_DIR="$SCRIPTS_DIR"; SKIP_BUILD=false
        fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }; warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }
        [[ "$fake_fn" == 1 ]] && { apt-get() { :; }; dnf() { :; }; yum() { :; }; apk() { :; }; }
        eval "$GATE"
        echo "GATE_PASSED"
    ) 2>&1 )" || rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    printf '=== %-44s → rc=%s  识别家族=%s ===\n' "$label" "$rc" "${LAST_FAM:-<空>}"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|FAIL|INFO)\]|GATE_PASSED' | sed 's/^/    /' | head -5
    [[ -n "$want_fam" ]] && { [[ "$LAST_FAM" == "$want_fam" ]] && ok_ || bad "发行版识别：期望 $want_fam 实际 ${LAST_FAM:-<空>}"; }
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
passed() { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望放行(rc=0) 实际 rc=$LAST_RC"; }
blocked() { [[ "$LAST_RC" -eq 1 ]] && ok_ || bad "期望拦截(rc=1) 实际 rc=$LAST_RC"; }

# 真实 os-release 格式（每行一个 KEY=VALUE，取自各发行版的实际文件形态）
DEBIAN12=$'ID=debian\nVERSION_ID="12"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"'
UBUNTU2204=$'ID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 22.04.3 LTS"\nVERSION_ID="22.04"'
ALINUX3=$'NAME="Alibaba Cloud Linux"\nVERSION="3"\nID="alinux"\nID_LIKE="rhel fedora centos"\nVERSION_ID="3"\nPRETTY_NAME="Alibaba Cloud Linux 3"'
ROCKY9=$'NAME="Rocky Linux"\nVERSION="9.3"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.3"\nPRETTY_NAME="Rocky Linux 9.3 (Blue Onyx)"'
CENTOS7=$'NAME="CentOS Linux"\nVERSION="7"\nID="centos"\nID_LIKE="rhel fedora"\nVERSION_ID="7"\nPRETTY_NAME="CentOS Linux 7 (Core)"'
ALPINE319=$'ID=alpine\nVERSION_ID=3.19.1\nPRETTY_NAME="Alpine Linux v3.19"'
AMZN2=$'NAME="Amazon Linux"\nVERSION="2"\nID="amzn"\nID_LIKE="centos rhel fedora"\nVERSION_ID="2"\nPRETTY_NAME="Amazon Linux 2"'
OPENSUSE=$'NAME="openSUSE Leap"\nVERSION="15.5"\nID="opensuse-leap"\nID_LIKE="suse opensuse"\nVERSION_ID="15.5"\nPRETTY_NAME="openSUSE Leap 15.5"'
SLES15=$'NAME="SLES"\nVERSION="15-SP5"\nID="sles"\nID_LIKE="suse"\nVERSION_ID="15.5"\nPRETTY_NAME="SUSE Linux Enterprise Server 15 SP5"'
ARCH=$'NAME="Arch Linux"\nPRETTY_NAME="Arch Linux"\nID=arch\nBUILD_ID=rolling'

echo "G1 被支持的系统必须放行（闸门绝不能误伤），且发行版识别正确"
run "G1a Debian 12 + apt-get"        "$DEBIAN12" "apt-get" 0 debian
passed; has 'GATE_PASSED'; lacks '无法识别本系统的包管理器'
run "G1b Ubuntu 22.04 + apt-get"     "$UBUNTU2204" "apt-get" 0 debian
passed; has 'GATE_PASSED'
run "G1c Alibaba Cloud Linux 3 + dnf" "$ALINUX3" "dnf" 0 rhel
passed; has 'GATE_PASSED'
run "G1d Rocky 9 + dnf"              "$ROCKY9" "dnf" 0 rhel
passed; has 'GATE_PASSED'
run "G1e CentOS 7（只有 yum，无 dnf）" "$CENTOS7" "yum" 0 rhel
passed; has 'GATE_PASSED'
run "G1f Alpine 3.19 + apk"          "$ALPINE319" "apk" 0 alpine
passed; has 'GATE_PASSED'

echo "G2 环境里残留同名 shell 函数时，探测只认可执行文件（复审 SH-1）"
# 机器是 RHEL 系，但环境里定义了 apt-get()/dnf()/yum()/apk() 包装函数。
# 用 command -v 探测会命中函数、把「只有 yum 二进制的 Amazon Linux 2」也判成有 dnf —— 闸门虽照样放行，
# 但后续 rrt__dnf_cmd 会返回不存在的 dnf。此处断言：识别不受函数干扰，且放行原因正确。
run "G2a Alibaba Cloud Linux 3 + dnf 二进制 + 同名函数" "$ALINUX3" "dnf" 1 rhel
passed; has 'GATE_PASSED'
run "G2b Amazon Linux 2 + 只有 yum 二进制 + 同名函数" "$AMZN2" "yum" 1 rhel
passed; has 'GATE_PASSED'

echo "G3 不支持的系统必须被拦截，且明说是哪一族"
run "G3a openSUSE Leap 15.5（zypper，无 apt/dnf/apk）" "$OPENSUSE" "" 0 suse
blocked; has '无法识别本系统的包管理器'; has 'SUSE/openSUSE 暂不支持'; has '未做任何改动'; lacks 'GATE_PASSED'
has "发行版族: suse"; has '系统: openSUSE Leap 15.5'
run "G3b SLES 15"                     "$SLES15" "" 0 suse
blocked; has 'SUSE/openSUSE 暂不支持'; lacks 'GATE_PASSED'
has '系统: SUSE Linux Enterprise Server 15 SP5'
run "G3c Arch（pacman）"              "$ARCH" "" 0 unknown
blocked; has '无法识别本系统的包管理器'; has '未做任何改动'; lacks 'GATE_PASSED'
run "G3d 无 os-release 的精简容器"   '' "" 0 unknown
blocked; has '无法识别本系统的包管理器'; lacks 'GATE_PASSED'

echo "G4 --skip-build（离线安装）不触发闸门"
out="$( (
    export PATH="$W/bin" RRT_OS_RELEASE_FILE="$W/os-release"   # 沿用 G3d 的空 os-release；PATH 隔离同 run()（只放 $W/bin）
    SCRIPT_DIR="$SCRIPTS_DIR"; SKIP_BUILD=true
    fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }
    eval "$GATE"; echo "GATE_PASSED"
) 2>&1 )"; rc=$?
[[ $rc -eq 0 ]] && printf '%s' "$out" | grep -q GATE_PASSED && ok_ || bad "SKIP_BUILD=true 时不应拦截"

echo "G5 lib/os.sh 缺失时：必须拦截并明说原因，不能静默放行也不能崩溃"
out="$( (
    SCRIPT_DIR="/nonexistent-$$"; SKIP_BUILD=false
    fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }
    eval "$GATE"; echo "GATE_PASSED"
) 2>&1 )"; rc=$?
printf '=== %-44s → rc=%s ===\n' "G5 os.sh 缺失" "$rc"
printf '%s\n' "$out" | grep -E '^\[(FAIL|INFO)\]|GATE_PASSED' | sed 's/^/    /' | head -3
[[ $rc -eq 1 ]] && ok_ || bad "os.sh 缺失应拦截(rc=1)，实际 rc=$rc"
printf '%s' "$out" | grep -q '无法识别本系统的包管理器' && ok_ || bad "应给出明确原因"

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ 发行版前置闸门 PASS"
exit "$FAIL"
