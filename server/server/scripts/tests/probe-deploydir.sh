#!/usr/bin/env bash
# 回归探针（复审 SH-8 部署侧）：deploy-embedded.sh 的 DEPLOY_DIR 规范化。
#
# 缺陷（本探针必须能复现）：--deploy-dir 的字符串判断全部拿**用户输入原样**比较。
#   D1 安全闸绕过：`--deploy-dir /root/`、`/home/`、`//` 不在拒绝名单的字符串里 → 放行 →
#                  mkdir -p + 把项目复制进家目录根（/）。
#   D2 提权豁免失效：`~/rrt/`、`~/rrt//` 仍判为「需要 root」（对非 root 新手是直接被拦）。
#   D3 「原地部署」误判成「复制」：`--deploy-dir <源码目录>/` 与 PROJECT_DIR 字符串不等 → 走复制分支（源=目标）。
# 修复后：参数解析后统一规范化（绝对路径 + 折叠重复斜杠 + 去尾斜杠），三种形态与规范形态结论一致。
#
# 被测对象：deploy-embedded.sh 的**原文片段**（按锚点抽取，不手抄）：
#   N  规范化块（参数解析后，从 `_ORIG_QUOTED` 之后的 `SERVER_DIR=` 重算处附近找）；
#   G1 提权豁免 case；G2 Stage 2 安全闸；G3 「是否复制项目」判断。
# 执行方式：每段放进**子 shell**（G2 原文含 exit 1），fail() 桩掉。
# 用法：bash probe-deploydir.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# ---- 抽取 ----
# 规范化块：从注释标记行「# 复审 SH-8」所在处的 `if _norm=` 起，到其后第一个顶格 fi，再带上紧随其去的尾斜杠 while + SERVER_DIR 重算
NORM="$(awk '
    /^if _norm="\$\(readlink -f "\$DEPLOY_DIR" 2>\/dev\/null\)" && \[\[ -n "\$_norm" \]\]; then$/ { p=1 }
    p { print; if ($0 ~ /^fi$/) exit }
' "$SRC")"
TRAIL="$(awk '
    /^while \[\[ "\$DEPLOY_DIR" == \*\/ && "\$DEPLOY_DIR" != "\/" \]\]; do DEPLOY_DIR="\$\{DEPLOY_DIR%\/\}"; done$/ { print; exit }
' "$SRC")"
G1="$(awk '/^    case "\$DEPLOY_DIR" in$/ {p=1} p {print} p && /^    esac$/ {exit}' "$SRC")"
G2="$(awk '/^if \[\[ -z "\$DEPLOY_DIR" \]\] \|\| \[\[ "\$DEPLOY_DIR" == "\/" \]\]/ {p=1} p {print} p && /^fi$/ {exit}' "$SRC")"
G3='if [[ "$DEPLOY_DIR" != "$PROJECT_DIR" ]]; then echo COPY; else echo INPLACE; fi'   # 原文 L899 的条件原样（该行只有这一判断）
[[ -n "$G1" && -n "$G2" ]] || { echo "未能抽出被测片段（结构变了？）"; exit 2; }
echo "抽出：规范化块 $(printf '%s\n' "$NORM" | grep -c .) 行；去尾斜杠 $(printf '%s\n' "$TRAIL" | grep -c .) 行；提权豁免 $(printf '%s\n' "$G1" | grep -c .) 行；安全闸 $(printf '%s\n' "$G2" | grep -c .) 行"

# norm <path> → 规范化后的 DEPLOY_DIR（修复前 NORM/TRAIL 为空 → 原样返回，这就是缺陷形态）
norm() {
    local DEPLOY_DIR="$1"
    [[ -n "$NORM" ]] && eval "$NORM"
    [[ -n "$TRAIL" ]] && eval "$TRAIL"
    printf '%s' "$DEPLOY_DIR"
}
HAS_NORM=false; [[ -n "$NORM" && -n "$TRAIL" ]] && HAS_NORM=true
echo "脚本是否含规范化块: $HAS_NORM"

# 各判断的结论（一律子 shell；路径先经 norm）
priv_exempt()  { ( DEPLOY_DIR="$(norm "$1")"; HOME="$2"; _NEED_PRIV=""; eval "$G1"; [[ "$_NEED_PRIV" == true ]] && echo need || echo exempt ); }
safe_rejects() { ( DEPLOY_DIR="$(norm "$1")"; fail() { :; }; eval "$G2" ) >/dev/null 2>&1 && echo allow || echo reject; }
copies()       { ( DEPLOY_DIR="$(norm "$1")"; PROJECT_DIR="$2"; eval "$G3" ); }

FAKE_HOME="/home/alice"
echo
echo "D1 安全闸：危险的部署目录必须被拒绝 —— 尾斜杠/重复斜杠形态不得绕过（空串也是危险输入）"
for p in "" "/" "//" "///" "/root" "/root/" "/root//" "/home" "/home/" "/home//"; do
    want=reject
    case "$p" in /|//|///|/root|/root/|/root//|/home|/home/|/home//) want=reject ;; esac
    r="$(safe_rejects "$p")"
    [[ "$r" == "$want" ]] && ok_ || bad "D1: <$p> 应被拒绝，实际 $r"
done
for p in "/opt/ridgericetalk" "/opt/ridgericetalk/" "/root/rrt" "$FAKE_HOME/rrt"; do
    r="$(safe_rejects "$p")"
    [[ "$r" == allow ]] && ok_ || bad "D1b: <$p> 是正常部署目录，应放行，实际 $r"
done

echo "D2 提权豁免：家目录下的部署目录（含尾斜杠/重复斜杠形态）不强制 root"
for p in "$FAKE_HOME/rrt" "$FAKE_HOME/rrt/" "$FAKE_HOME//rrt" "$FAKE_HOME"; do
    r="$(priv_exempt "$p" "$FAKE_HOME")"
    [[ "$r" == exempt ]] && ok_ || bad "D2: <$p> 应豁免提权，实际 $r"
done
for p in "/opt/ridgericetalk" "/opt/ridgericetalk/" "/srv/rrt"; do
    r="$(priv_exempt "$p" "$FAKE_HOME")"
    [[ "$r" == need ]] && ok_ || bad "D2b: <$p> 在家目录之外，应需要 root，实际 $r"
done
# 家目录**前缀相似**的路径（/home/alice2）不属于豁免范围
r="$(priv_exempt "$FAKE_HOME"x/rrt "$FAKE_HOME")"; [[ "$r" == need ]] && ok_ || bad "D2c: <${FAKE_HOME}x/rrt> 不是家目录，应需要 root，实际 $r"

echo "D3 「原地部署」判断：源码目录的各种等价写法都应判为原地部署，不走复制分支"
PD="/opt/ridgericetalk-src"
for p in "$PD" "$PD/" "$PD//"; do
    r="$(copies "$p" "$PD")"
    [[ "$r" == INPLACE ]] && ok_ || bad "D3: <$p> 就是源码目录，应原地部署，实际 $r"
done
r="$(copies "/opt/ridgericetalk" "$PD")"; [[ "$r" == COPY ]] && ok_ || bad "D3b: 别的目录应走复制分支，实际 $r"

echo "D4 规范化本身：相对路径补成绝对路径；目录尚不存在时也要规范化"
W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-dd-$$)"
r="$( cd "$W" && norm "rrt-new" )"      ; [[ "$r" == "$W/rrt-new" ]] && ok_ || bad "D4a: 相对路径 rrt-new → [$r]（期望 $W/rrt-new）"
r="$( cd "$W" && norm "./rrt-new" )"    ; [[ "$r" == "$W/rrt-new" ]] && ok_ || bad "D4b: ./rrt-new → [$r]"
r="$( norm "$W/exists/" )"; mkdir -p "$W/exists" 2>/dev/null
r="$( norm "$W/exists/" )"; [[ "$r" == "$(readlink -f "$W/exists")" ]] && ok_ || bad "D4c: 已存在目录带尾斜杠 → [$r]"
r="$( norm "$W/a//b/" )"; [[ "$r" == "$W/a/b" ]] && ok_ || bad "D4d: 尚不存在的 a//b/ → [$r]（期望 $W/a/b）"
[[ "$(norm "/")" == "/" ]] && ok_ || bad "D4e: 根目录规范化后应为 /，实际 [$(norm "/")]"
rm -rf "$W"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ deploy-embedded.sh DEPLOY_DIR 规范化 PASS"
exit "$FAIL"
