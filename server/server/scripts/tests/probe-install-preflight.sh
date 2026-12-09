#!/usr/bin/env bash
# 回归探针（复审 SH-6 + 自查 R-0）：install.sh 的「缺少基础工具」提示块。
#
# 被测对象：install.sh 里从 `_RRT_PM="$(...)"` 到 `exit 1 / fi` 这一段原文（按锚点抽取，不改被测文件）。
# 探针把这段放进子 shell，桩掉包管理器探测、command -v、id，观察：
#   - 是否打印了 unbound variable（SH-6：apk/unknown 分支不赋值 _RRT_SUDO）
#   - 缺 git 时给出的安装提示是否正确
#   - 只缺 curl 时：通过 wget 进入的用户不应被要求安装 curl（R-0）
#   - git/tar 缺失时：仍必须拦截并给出正确提示（不能因 R-0 的放宽而漏掉真依赖）
#
# 「先红后绿」：本探针先在未修改的 install.sh 上跑，确认它**能抓到**这两个缺陷，再修。
# 用法：bash probe-install-preflight.sh <path-to-install.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/../../install.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }
# 守卫放宽为「路径以 install.sh 结尾」（绝对路径形态在 MSYS/Linux 上分别是 /z/… 与 $_TROOT/../../，
# 逐目录匹配会误伤；真正的防线是下方抽取锚点必须命中，抽不到会 exit 2）。
[[ "$SRC" == *install.sh ]] || { echo "路径不对：$SRC"; exit 2; }

# 抽取被测代码块：从 `_RRT_PM="$(_rrt_pkg_manager)"` 起，做 if/fi 配对计数，到**包含 exit 1 的那个顶层 if**
# 收尾时结束。
# 为什么不取「其后第一个顶格 fi」：修复后的代码在主 if 之前多了一个独立的 `if … fi`（下载器探测），
# 第一个 fi 在那里就出现了 —— 被测块被截断在拦截逻辑之前，B 组（真依赖缺失）全部「放行」。
# 靠结构猜测的抽取范围在代码结构变化后会静默失效；失效成全红还算幸运，反方向就是静默通过。
BLOCK="$(awk '
    /^_RRT_PM="\$\(_rrt_pkg_manager\)"$/ { p=1 }
    p {
        print
        if ($0 ~ /^if /) depth++
        if ($0 ~ /^fi$/) { depth--; if (depth == 0 && seen_exit) exit }
        if ($0 ~ /^    exit 1$/) seen_exit=1
    }
' "$SRC")"
[[ -n "$BLOCK" ]] && printf '%s\n' "$BLOCK" | tail -1 | grep -qx 'fi' || { echo "未能抽出被测代码块（install.sh 结构变了？）"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q '^    exit 1$' || { echo "抽出的块不含 exit 1（抽取范围不对）"; exit 2; }
echo "抽出被测块：$(printf '%s\n' "$BLOCK" | wc -l) 行，含 $(printf '%s\n' "$BLOCK" | grep -c '^if ') 个顶层 if"

# run <label> <pkg_manager> <MISSING tools, space separated; 空=全都有> <uid> → LAST_RC / LAST_OUT / LAST_ERR
run() {
    local label="$1" pm="$2" missing="$3" uid="$4" rc=0 out="" err=""
    out="$( (
        exec 2>&1
        set -u
        _rrt_pkg_manager() { printf '%s\n' "$PM"; }
        command() {
            # 只桩 `-v <name>`：在「缺失」名单里的返回 127（并留痕），其余返回 0；别的参数转给内建
            if [[ "${1:-}" == "-v" && $# -eq 2 ]]; then
                local t; for t in $MISSING; do [[ "$t" == "$2" ]] && return 127; done; return 0
            fi
            builtin command "$@"
        }
        id() { [[ "${1:-}" == "-u" ]] && { printf '%s\n' "$UID_"; return 0; }; builtin id "$@"; }
        PM="$pm" MISSING="$missing" UID_="$uid"
        eval "$BLOCK"
        echo "PREFLIGHT_PASSED"
    ) )"; rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    printf '=== %-46s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | sed 's/^/    /' | head -8
}
passed()  { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "$1: 期望放行(rc=0) 实际 rc=$LAST_RC"; }
blocked() { [[ "$LAST_RC" -eq 1 ]] && ok_ || bad "$1: 期望拦截(rc=1) 实际 rc=$LAST_RC"; }
has()     { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "$1: 应包含 [$2]"; }
lacks()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "$1: 不应包含 [$2]" || ok_; }
nounbound() { printf '%s' "$LAST_OUT" | grep -qiE 'unbound variable|unbound variable|parameter not set|nullary' && bad "$1: 出现未定义变量错误" || ok_; }

echo "A. 工具齐全 → 放行"
run "A1 apt 系 / root / 全都有"                 apt      ""           0
passed "A1"; has "PREFLIGHT_PASSED" "PREFLIGHT_PASSED"; lacks "缺少基础工具" "缺少基础工具"; nounbound "A1"
run "A2 apk 系 / 非 root / 全都有"              apk      ""           1000
passed "A2"; has "PREFLIGHT_PASSED" "PREFLIGHT_PASSED"; nounbound "A2"
run "A3 未知包管理器 / 全都有"                  unknown  ""           0
passed "A3"; has "PREFLIGHT_PASSED" "PREFLIGHT_PASSED"; nounbound "A3"

echo "B. 真依赖缺失 → 必须拦截，提示要正确（SH-6：apk 与未知发行版分支不得崩）"
run "B1 apt / 非 root / 缺 git"                 apt      "git"        1000
blocked "B1"; has "[FAIL] 缺少基础工具: git" "git"; has "sudo apt-get install -y git" "sudo apt-get install -y git"; has "非 root 需要 sudo" "非 root 提示"; nounbound "B1"
run "B2 dnf / 非 root / 缺 git tar"             dnf      "git tar"    1000
blocked "B2"; has "缺少基础工具: git tar" "git tar"; has "sudo dnf install -y git tar" "sudo dnf install -y git tar"; nounbound "B2"
run "B3 apk / root / 缺 git"                    apk      "git"        0
blocked "B3"; has "apk add --no-cache git" "apk add --no-cache git"; nounbound "B3"; lacks "非 root 需要 sudo" "非 root 提示"
run "B4 apk / 非 root / 缺 git"                 apk      "git"        1000
blocked "B4"; has "apk add --no-cache git" "apk add --no-cache git"; nounbound "B4"; has "非 root 需要 sudo" "非 root 提示"
run "B5 未知包管理器 / 非 root / 缺 git"          unknown  "git"        1000
blocked "B5"; has "未识别的包管理器" "未识别的包管理器"; nounbound "B5"
run "B6 未知包管理器 / root / 缺 git"             unknown  "git"        0
blocked "B6"; has "未识别的包管理器" "未识别的包管理器"; nounbound "B6"

echo "C. 只缺 curl（R-0）：安装脚本不该把 curl 当硬依赖"
run "C1 wget 可用、curl 缺失 / apt / root"       apt      "curl"       0
passed "C1"; has "PREFLIGHT_PASSED" "PREFLIGHT_PASSED"; lacks "缺少基础工具" "缺少基础工具"
run "C2 wget 可用、curl 缺失 / dnf / 非 root"    dnf      "curl"       1000
passed "C2"; lacks "缺少基础工具" "缺少基础工具"
run "C3 curl 缺失、wget 也缺失 / apt / root"     apt      "curl wget"  0
blocked "C3"; has "缺少下载工具: curl 或 wget" "缺少下载工具: curl 或 wget"; has "有其一即可" "有其一即可"; has "apt-get install -y curl" "apt-get install -y curl"; lacks "非 root 需要 sudo" "非 root 提示"
run "C4 curl 缺失、wget 也缺失 / apk / 非 root"  apk      "curl wget"  1000
blocked "C4"; has "apk add --no-cache curl" "apk add --no-cache curl"; has "非 root 需要 sudo" "非 root 提示"; nounbound "C4"
run "C5 下载器缺失 + 同时缺 git / dnf / 非 root" dnf     "git curl wget" 1000
blocked "C5"; has "缺少基础工具: git" "缺少基础工具: git"; has "dnf install -y git curl" "dnf install -y git curl"; nounbound "C5"
run "C6 curl 缺失、wget 也缺失 / 未知包管理器"  unknown  "curl wget"  0
blocked "C6"; has "未识别的包管理器" "未识别的包管理器"; nounbound "C6"

echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ install.sh 预检 PASS"
exit "$FAIL"
