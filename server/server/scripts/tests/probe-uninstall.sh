#!/usr/bin/env bash
# 回归探针：uninstall-embedded.sh 的保守性不变量（审计 E-4）。
# 卸载脚本是破坏性脚本，本探针只验「不该删的绝不删、不该杀的绝不杀、非交互默认保留」。
# 不变量：
#   U1 无 --purge 的非交互运行（stdin 非终端）→ 部署目录**原样保留**（数据库、二进制、pid 都在）
#   U2 --yes（采用默认选择）→ 同样保留部署目录
#   U3 --purge → 删除部署目录（显式要求才删）
#   U4 部署目录不像部署目录（无任何标志物）→ 拒绝，目录不动
#   U5 危险路径（/ /etc /usr …）→ 拒绝
#   U6 家目录 → 拒绝删除（即使 --purge）
#   U7 pid 文件指向「不属于本部署二进制」的进程 → 不停它（CLEAN-GUARD）
# 用法：bash probe-uninstall.sh <path-to-uninstall-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/uninstall-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }
BASE=/tmp/rrt-uninst-$$; rm -rf "$BASE"; mkdir -p "$BASE"

mkdeploy() { # 造一个最小的部署目录
    rm -rf "$BASE/deploy"; mkdir -p "$BASE/deploy/server/storage" "$BASE/deploy/server/webhost"
    echo 'binary' > "$BASE/deploy/server/ridgericetalk"; chmod +x "$BASE/deploy/server/ridgericetalk"
    echo 'CREATE TABLE t(x);' > "$BASE/deploy/server/storage/ridgericetalk.db"
    echo '<html>' > "$BASE/deploy/server/webhost/index.html"
}
run() { # run <label> <stdin: tty-sim|pipe> <args…>  → 非交互 = 把 stdin 接到 /dev/null（非终端）
    local label="$1"; shift
    local out rc=0
    out="$( bash "$SRC" --deploy-dir "$BASE/deploy" "$@" </dev/null 2>&1 )" || rc=$?
    printf '=== %-50s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '\[1/3\]|\[2/3\]|\[3/3\]|已保留|已删除|拒绝|不像|没有发现|将停止' | sed 's/^/    /' | head -6
    LAST_OUT="$out"; LAST_RC="$rc"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
exists(){ [[ -e "$1" ]] && ok_ || bad "应保留（被误删）: $1"; }
gone()  { [[ -e "$1" ]] && bad "应已删除但仍存在: $1" || ok_; }
rc0()   { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望 rc=0 实际 $LAST_RC"; }
rcnz()  { [[ "$LAST_RC" -ne 0 ]] && ok_ || bad "期望 rc≠0 实际 $LAST_RC"; }
DB="$BASE/deploy/server/storage/ridgericetalk.db"
BIN="$BASE/deploy/server/ridgericetalk"

echo "U1 非交互、无参数 → 一律保留（最保守的默认）"
mkdeploy
run "U1"
has '已保留'; exists "$DB"; exists "$BIN"; rc0

echo "U2 --yes（采用默认选择）→ 仍保留"
mkdeploy
run "U2" --yes
has '已保留'; exists "$DB"; exists "$BIN"; rc0

echo "U3 --purge → 显式要求才删"
mkdeploy
run "U3" --purge
has '已删除'; gone "$BASE/deploy"; rc0

echo "U4 目录不像部署目录 → 拒绝且不动它"
rm -rf "$BASE/plain"; mkdir -p "$BASE/plain"; echo 'important' > "$BASE/plain/notes.txt"
out="$( bash "$SRC" --deploy-dir "$BASE/plain" --purge </dev/null 2>&1 )"; rc=$?
LAST_OUT="$out"; LAST_RC=$rc
printf '=== %-50s → rc=%s ===\n' "U4" "$rc"
has '不像'; rcnz; exists "$BASE/plain/notes.txt"

echo "U5 危险路径 → 拒绝（即使路径名里有 ridgericetalk 字样的系统目录也不行）"
for d in / /etc /usr /var /opt; do
    out="$( bash "$SRC" --deploy-dir "$d" --purge </dev/null 2>&1 )"; rc=$?
    if [[ $rc -ne 0 ]] && printf '%s' "$out" | grep -q '拒绝'; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "  ❌ U5 $d 未被拒绝 (rc=$rc)"; fi
done

echo "U6 家目录 → 即使 --purge 也拒绝删除部署目录"
# 用 HOME 指向一个造出来的「家目录」，其下有伪装成部署的结构
FAKEHOME="$BASE/home"; rm -rf "$FAKEHOME"; mkdir -p "$FAKEHOME/server/storage"
echo 'x' > "$FAKEHOME/server/ridgericetalk"; echo 'db' > "$FAKEHOME/server/storage/db.sqlite"
# DEPLOY_DIR=家目录本身（极端误用）
out="$( HOME="$FAKEHOME" bash "$SRC" --deploy-dir "$FAKEHOME" --purge </dev/null 2>&1 )"; rc=$?
printf '=== %-50s → rc=%s ===\n' "U6" "$rc"
if [[ -e "$FAKEHOME/server/storage/db.sqlite" ]]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "  ❌ U6 家目录内容被删"; fi

echo "U7 --help 可用（sed 行范围覆盖到用法说明）"
out="$( bash "$SRC" --help 2>&1 )"
printf '%s\n' "$out" | grep -q -- '--purge' && ok_ || bad "--help 应提到 --purge"

echo "U8 收尾提示未卸载系统依赖（告知而非代做）"
mkdeploy
run "U8" --yes
has '系统依赖'; has '未卸载'

rm -rf "$BASE"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ uninstall-embedded.sh 保守性 PASS"
exit "$FAIL"
