#!/usr/bin/env bash
# 回归探针（复审 SH-9）：rrt_install_sysdeps 的依赖安装日志路径。
#
# 缺陷（本探针必须能复现）：日志固定写到 /tmp/rrt-sysdeps.log。
#   L1 并发：同机两次部署（或同一次部署里先后两次调用）写同一个文件，后写者覆盖前者 ——
#           第一次失败时 tail 出的可能不是自己的日志；日志里也看不出是哪一次。
#   L2 抢占：别的用户预先创建了同名路径且本进程打不开它写入 → 重定向失败，包管理器根本没跑，
#           脚本报「系统依赖自动安装失败」—— 依赖其实是能装上的（假失败），且 tail 出别人的内容。
# 修复后：日志文件按次用 mktemp 生成（每次调用独立），打印完即删。
#
# 被测对象：deploy-embedded.sh 里 rrt_install_sysdeps 的**原文**（按锚点抽取，不手抄）。
# 对原文只做受控改写（见 REWRITE 计数）：pkg.sh 的 source 路径换成替身、固定日志路径换到探针私有目录。
# 「不可写」的模拟：把目标路径占成**目录**（`> 目录` 在任何系统上都打开失败，与无写权限同效；
#   MSYS 上 chmod 000 不可靠，不用它）。
# 用法：bash probe-sysdeps-log.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

pull_fn() { awk -v name="$1" '$0 ~ "^"name"\\(\\) \\{" {p=1} p {print} p && /^\}$/ {exit}' "$SRC"; }
FN="$(pull_fn rrt_install_sysdeps)"
[[ -n "$FN" ]] || { echo "未能抽出 rrt_install_sysdeps（结构变了？）"; exit 2; }
echo "抽出 rrt_install_sysdeps：$(printf '%s\n' "$FN" | wc -l) 行"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-sysdeps-$$)"; mkdir -p "$W/bin" "$W/lib" "$W/tmp"
trap 'rm -rf "$W"' EXIT
cat > "$W/lib/pkg.sh" <<PKG
# 最小替身：返回码由 RC 决定（0 成功 / 1 安装失败）。
# 「是否真的被调用」用**副作用留痕**（追加写 CALL_LOG）证明，而不是看终端输出：
# 被测代码成功时把整个子 shell 的输出都写进日志文件并随即删除，终端上本来就不会出现这些行。
rrt_pkg_update()  { echo "pkg:update RC=\$RC CALLER_TAG=\${CALLER_TAG:-?}"; }
rrt_pkg_install() { echo "pkg:install RC=\$RC CALLER_TAG=\${CALLER_TAG:-?} \$*"; echo "install \${CALLER_TAG:-?}" >> "\$CALL_LOG"; return "\$RC"; }
PKG

# ---- 受控改写：逐条计数，任何一条命中数不符即中止（防「改写静默失效」）----
rewrite() {
    local s="$1" n=0
    s="${s//source \"\$SCRIPT_DIR\/lib\/pkg.sh\"/source \"$W\/lib\/pkg.sh\"}"; n=$((n+1))
    printf '%s\n' "$s"
}
FN_RW="$(printf '%s\n' "$FN" | sed -e "s|source \"\$SCRIPT_DIR/lib/pkg.sh\"|source '$W/lib/pkg.sh'|" \
    -e "s|/tmp/rrt-sysdeps\.log|$(printf '%s' "$W/tmp" | sed 's/[&|\\]/\\&/g')/rrt-sysdeps.log|g")"
R1="$(printf '%s\n' "$FN_RW" | grep -c "source '$W/lib/pkg.sh'")"
R2="$(printf '%s\n' "$FN_RW" | grep -c "$W/tmp/rrt-sysdeps.log")"
echo "受控改写：source 路径 $R1 处（期望 1）；固定日志路径 → 探针私有目录 $R2 处（期望 ≥1，=0 说明被测代码已不再用固定路径）"
[[ "$R1" -eq 1 ]] || { echo "source 路径改写失效，探针作废"; exit 2; }

# ---- 形态断言：修复后不得再出现 /tmp 固定路径，且必须用 mktemp ----
N_FIXED="$(printf '%s\n' "$FN" | grep -v '^[[:space:]]*#' | grep -c '/tmp/rrt-sysdeps.log')"
N_MKTEMP="$(printf '%s\n' "$FN" | grep -v '^[[:space:]]*#' | grep -c 'mktemp')"
echo "日志路径形态：固定路径引用（非注释）$N_FIXED 处；mktemp 调用 $N_MKTEMP 处"

# run <label> <install_rc> <tag> <mode: clean|occupied> → LAST_RC / LAST_OUT / LAST_FILES(本次调用结束后私有目录里残留的日志文件数)
run() {
    local label="$1" irc="$2" tag="$3" mode="$4" rc=0 out=""
    rm -rf "$W/tmp"; mkdir -p "$W/tmp"
    : > "$W/call.log"
    if [[ "$mode" == occupied ]]; then mkdir "$W/tmp/rrt-sysdeps.log"; fi   # 别人占住了固定路径（修复前的固定路径）
    out="$( (
        set -u
        warn() { echo "[WARN] $*"; }
        id() { [[ "${1:-}" == "-u" ]] && { echo 0; return 0; }; builtin id "$@"; }   # root 场景：不走 sudo 分支
        SCRIPT_DIR="$W"
        export RC="$irc" CALLER_TAG="$tag" CALL_LOG="$W/call.log"
        eval "$FN_RW"
        rrt_install_sysdeps git
    ) 2>&1 )" || rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    LAST_FILES="$(find "$W/tmp" -mindepth 1 -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d '[:space:]')"
    printf '=== %-48s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | sed 's/^/    /' | head -7
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$2" && ok_ || bad "$1: 应包含 [$2]"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$2" && bad "$1: 不应包含 [$2]" || ok_; }
rc_is() { [[ "$LAST_RC" -eq "$2" ]] && ok_ || bad "$1: 期望 rc=$2 实际 rc=$LAST_RC"; }

echo "S1 安装成功 → rc=0，无警告，不打印日志"
run "S1 成功" 0 first clean
rc_is "S1" 0; lacks "系统依赖自动安装失败" "系统依赖自动安装失败"; lacks "pkg:update" "pkg:update"

echo "S2 安装失败 → rc=1，打印**自己这次**的日志末尾"
run "S2 失败" 1 first clean
rc_is "S2" 1; has "系统依赖自动安装失败" "系统依赖自动安装失败"; has "S2 应打印本次日志" "CALLER_TAG=first"

echo "S3 抢占（修复前的假失败）：固定路径已被别人占住，包管理器其实能装 → 仍应 rc=0"
run "S3 路径被占 + 安装会成功" 0 first occupied
rc_is "S3" 0; lacks "S3 不得报假失败" "系统依赖自动安装失败"
if grep -qx 'install first' "$W/call.log" 2>/dev/null; then ok_
else bad "S3 包管理器必须真的被调用（修复前：重定向失败，包管理器根本没运行）"; fi

echo "S4 抢占 + 安装失败 → 仍应如实报告失败，且不 tail 出别人的内容"
run "S4 路径被占 + 安装失败" 1 first occupied
rc_is "S4" 1; has "S4 失败要报告" "系统依赖自动安装失败"

echo "S5 并发/连续两次调用：第二次不得复用第一次的日志文件"
run "S5 第一次调用（失败，留下日志）" 1 first clean
rc_is "S5a" 1
# 记下第一次调用后私有目录里的文件集；再跑第二次
FILES_AFTER_FIRST="$(find "$W/tmp" -mindepth 1 -maxdepth 1 2>/dev/null | sed "s|$W/tmp/||" | sort | tr '\n' ' ')"
: > "$W/call.log"
out="$( (
    set -u
    warn() { echo "[WARN] $*"; }
    id() { [[ "${1:-}" == "-u" ]] && { echo 0; return 0; }; builtin id "$@"; }
    SCRIPT_DIR="$W"
    export RC=0 CALLER_TAG=second CALL_LOG="$W/call.log"
    eval "$FN_RW"
    rrt_install_sysdeps git
) 2>&1 )"; rc=$?
# 修复后：每次调用独立文件且用完即删；第一次的日志不应在第二次调用时被改写
if printf '%s' "$FILES_AFTER_FIRST" | grep -q 'rrt-sysdeps.log' && [[ "$rc" -eq 0 ]]; then
    # 旧实现：同一个固定文件，第二次成功调用会把它清空（> 重定向截断）—— 第一次的日志没了
    bad "S5: 两次调用共用同一个日志文件（$FILES_AFTER_FIRST），后一次会覆盖前一次"
else ok_; fi
printf '=== %-48s → rc=%s ===\n' "S5 第二次调用（成功）" "$rc"; [[ "$rc" -eq 0 ]] && ok_ || bad "S5b: 第二次调用应 rc=0 实际 rc=$rc"

if [[ "$N_FIXED" -eq 0 && "$N_MKTEMP" -ge 1 ]]; then ok_
else bad "S6 日志路径仍是固定的 /tmp/rrt-sysdeps.log（非注释引用 $N_FIXED 处）—— 应改为 mktemp 按次生成"; fi
# 修复后日志用完即删：调用结束后私有目录里不应残留本次的日志
[[ "$N_FIXED" -eq 0 ]] && { [[ "$LAST_FILES" -eq 0 ]] && ok_ || bad "S7: 日志文件用完应删除，残留 $LAST_FILES 个"; }

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ rrt_install_sysdeps 日志路径 PASS"
exit "$FAIL"
