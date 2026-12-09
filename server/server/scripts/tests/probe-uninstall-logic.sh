#!/usr/bin/env bash
# 回归探针（复审 SH-3 / SH-8）—— 卸载脚本的**纯逻辑**部分：路径归属判定、DEPLOY_DIR 规范化、
# 以及对「源码里确实包含这些修复」的结构断言。
#
# 覆盖边界（如实声明）：本机是 Windows Git Bash。它的 /proc 是 MSYS 模拟，/proc/<pid>/exe 的
# 形态与 Linux 不同，exe_of 的 `[[ -e /proc/$pid/exe ]]` 把关在这里过不去。因此本探针
# **不测** exe_of / pids_for_exe 的运行时行为，也不测 (deleted) 后缀在真实内核上的形态 ——
# 那些必须在 Linux 真机或演练机容器上做端到端验证（probe-uninstall-e2e，见 V5 矩阵）。
# 本探针只保证：被测文件里确实有这些修复，且纯路径逻辑正确。
# 用法：bash probe-uninstall-logic.sh <path-to-server/scripts/uninstall-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/uninstall-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }
check() { if [[ "$2" == "$3" ]]; then ok_; else bad "$1: 期望 [$3] 实际 [$2]"; fi; }
pull_fn() { awk -v name="$1" '$0 ~ "^"name"\\(\\)" {p=1} p {print} p && /^}/ {exit}' "$SRC"; }

echo "T0 结构断言：修复确实在源码里"
grep -qE '^SERVER_BINS=\( "\$SERVER_DIR/ridgericetalk" "\$SERVER_DIR/ridgericetalk-server" \)' "$SRC" \
    && ok_ || bad "SERVER_BINS 必须同时含 ridgericetalk 与 ridgericetalk-server（SH-3 场景 b：离线包部署）"
EXE_OF="$(pull_fn exe_of)"
[[ -n "$EXE_OF" ]] && ok_ || bad "抽不出 exe_of"
printf '%s\n' "$EXE_OF" | grep -qF '${exe% (deleted)}' && ok_ || bad "exe_of 必须用 \${exe% (deleted)} 剥后缀（SH-3 场景 a：原子换装）"
# exe_of 与 pids_for_exe 都必须经 exe_of 取路径（保证 (deleted) 剥离对两处都生效）
PIDS="$(pull_fn pids_for_exe)"
printf '%s\n' "$PIDS" | grep -q 'exe_of "\$p"' && ok_ || bad "pids_for_exe 的 /proc 扫描必须经 exe_of 取路径（否则 (deleted) 剥离只修了一半）"
# 停进程之后、删 pid 文件/删目录之前，必须有「活着但核不了归属 → 中止」
l_abort="$(grep -n 'if \[\[ -n "\$UNVERIFIED_PID" \]\]; then' "$SRC" | head -1 | cut -d: -f1)"
l_rmpid="$(grep -n 'rm -f "\$PID_FILE"' "$SRC" | head -1 | cut -d: -f1)"
l_purge="$(grep -n 'rm -rf -- "\$DEPLOY_DIR"' "$SRC" | head -1 | cut -d: -f1)"
l_banner="$(grep -n '^banner "卸载完成"' "$SRC" | head -1 | cut -d: -f1)"
if [[ -n "$l_abort" && -n "$l_rmpid" && -n "$l_purge" && -n "$l_banner" ]] \
   && [[ "$l_abort" -lt "$l_rmpid" && "$l_abort" -lt "$l_purge" && "$l_abort" -lt "$l_banner" ]]; then ok_
else bad "中止点(L${l_abort:-?})必须先于删 pid 文件(L${l_rmpid:-?})、删目录(L${l_purge:-?})、完成横幅(L${l_banner:-?})"; fi
sed -n "${l_abort},$((l_abort+8))p" "$SRC" | grep -qE '\brm\b' && bad "中止分支里不应有任何 rm" || ok_
# 中止分支必须 exit 1（否则会继续往下走到「卸载完成」）
sed -n "${l_abort},$((l_abort+8))p" "$SRC" | grep -qE '^\s*exit 1' && ok_ || bad "中止分支必须 exit 1"
# 规范化必须在安全闸之前（闸门靠字符串匹配拦系统目录，带尾斜杠的形态不能漏过）
l_norm="$(grep -n '复审 SH-8：规范化部署目录' "$SRC" | head -1 | cut -d: -f1)"
l_gate="$(grep -n '拒绝把系统目录当作部署目录卸载' "$SRC" | head -1 | cut -d: -f1)"
[[ -n "$l_norm" && -n "$l_gate" && "$l_norm" -lt "$l_gate" ]] && ok_ || bad "规范化(L${l_norm:-?})必须先于安全闸(L${l_gate:-?})"

echo "T1 (deleted) 后缀剥离表达式（与 exe_of 逐字相同的表达式）"
suffix_strip() { local exe="$1"; printf '%s\n' "${exe% (deleted)}"; }
check "在线构建二进制 + deleted"   "$(suffix_strip '/opt/ridgericetalk/server/ridgericetalk (deleted)')" '/opt/ridgericetalk/server/ridgericetalk'
check "离线包二进制 + deleted"      "$(suffix_strip '/opt/ridgericetalk/server/ridgericetalk-server (deleted)')" '/opt/ridgericetalk/server/ridgericetalk-server'
check "无后缀原样"                   "$(suffix_strip '/opt/ridgericetalk/server/ridgericetalk')" '/opt/ridgericetalk/server/ridgericetalk'
check "不以该后缀结尾的名字不被误剥" "$(suffix_strip '/opt/x/deleted')" '/opt/x/deleted'
check "中间出现该字样不被误剥"       "$(suffix_strip '/opt/a (deleted) b/ridgericetalk')" '/opt/a (deleted) b/ridgericetalk'

echo "T2 归属判定 is_server_exe（真源函数原文；只做路径精确等于）"
eval "$(pull_fn is_server_exe)"
SERVER_DIR=/opt/ridgericetalk/server
SERVER_BINS=( "$SERVER_DIR/ridgericetalk" "$SERVER_DIR/ridgericetalk-server" )
t() { local r=no; is_server_exe "$2" && r=yes; check "$1" "$r" "$3"; }
t "在线构建二进制"                 "$SERVER_DIR/ridgericetalk"                     yes
t "离线包二进制（SH-3 场景 b）"    "$SERVER_DIR/ridgericetalk-server"              yes
t "同名但不在部署目录"             "/usr/local/bin/ridgericetalk"                   no
t "部署目录的子串路径"             "/opt/ridgericetalk/server_old/ridgericetalk"    no
t "前缀相同的更长文件名"           "$SERVER_DIR/ridgericetalk-helper"              no
t "LiveKit 二进制不是服务端"       "$SERVER_DIR/third_party/livekit/livekit-server" no
t "空路径"                         ""                                              no
t "未规范化的双斜杠路径判否（说明 SH-8 规范化是必要的）" "/opt/ridgericetalk//server/ridgericetalk" no

echo "T3 DEPLOY_DIR 规范化（SH-8）—— 抽出真源里的规范化块原文执行"
NORM="$(awk '/复审 SH-8：规范化部署目录/ {armed=1; next} armed && /^if _norm=/ {p=1} p {print} p && /^SERVER_DIR=/ {exit}' "$SRC")"
[[ -n "$NORM" ]] || { echo "未能抽出规范化代码块"; exit 2; }
norm() { ( eval "$NORM" >/dev/null 2>&1; printf '%s\n' "$DEPLOY_DIR" ); }
W="$(mktemp -d)"; mkdir -p "$W/opt/ridgericetalk" "$W/opt/x/y"
n() { check "$1" "$(DEPLOY_DIR="$2" norm)" "$3"; }
n "已存在目录 + 尾斜杠"        "$W/opt/ridgericetalk/"    "$W/opt/ridgericetalk"
n "已存在目录 + 中间双斜杠"    "$W/opt//ridgericetalk"    "$W/opt/ridgericetalk"
n "多重斜杠"                   "$W/opt///x//y/"           "$W/opt/x/y"
n "已存在的二级目录 + 尾斜杠"  "$W/opt/x/y/"              "$W/opt/x/y"
n "不存在的目录 + 尾斜杠"      "$W/opt/not-yet-deployed/" "$W/opt/not-yet-deployed"
n "不存在的目录 + 双斜杠"      "$W/opt//not-yet-deployed" "$W/opt/not-yet-deployed"
rm -rf "$W"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ 卸载脚本纯逻辑 PASS（/proc 层端到端行为须在 Linux 上另测，见文件头声明）"
exit "$FAIL"
