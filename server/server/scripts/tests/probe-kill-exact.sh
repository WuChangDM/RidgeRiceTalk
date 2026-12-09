#!/usr/bin/env bash
# 回归探针（复审 SH-7）：kill-server.sh 的 stop_posix 对 EXES 的匹配必须是「可执行文件路径精确比较」，
# 不得用 `pgrep -f <路径>`（整条命令行 + 正则）。
#
# 旧实现的后果（本探针必须能复现）：
#   K1 tail -f <deploy>/ridgericetalk/logs/x.log          → 被杀（命令行里含该路径）
#   K2 vim  <deploy>/ridgericetalk.conf                   → 被杀（`.` 是正则通配）
#   K3 邻近目录/别的部署目录的同名二进制                    → 被杀（子串）
# 期望：只停「/proc/<pid>/exe 等于目标路径（剥 ` (deleted)`）」的进程。
#
# 模拟方式：被测函数的进程发现只经由 `pgrep` 与 `/proc` 两个入口。本机是 Git Bash（无 pgrep、
# /proc 是 MSYS 的），所以：
#   - 把被测函数原文里的 `/proc/` 路径前缀改写为探针的假 proc 目录（改写以「字面量 /proc/ 出现」为准）；
#     假 proc 里每个进程一个目录，`exe` 是一个**文本文件**，内容是该进程的可执行文件路径
#     （MSYS 符号链接不可靠，不依赖它）；`[[ -e … ]]` 对普通文件成立。
#   - readlink -f <exe>：桩，读出文本内容（并原样保留 ` (deleted)`，与真实 readlink 一致）。
#   - pgrep：桩，忠实模拟 `pgrep -f`（整条命令行正则匹配）并记录调用 —— 仍在用它的实现会拿到无关进程。
# kill 用桩记录，不动任何真实进程。
# 用法：bash probe-kill-exact.sh <path-to-server/scripts/kill-server.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/kill-server.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }
# 被测代码 = 顶层 _pids_by_exe（进程发现）+ stop_posix（收集并停止）。两个都要带上：
# SH-7 修复把 _pids_by_exe 提成了顶层函数，只抽 stop_posix 的话 runner 里它未定义 → 谁都不被停（假安全）。
pull_fn() { awk -v name="$1" '$0 ~ "^"name"\\(\\) \\{" {p=1} p {print} p && /^\}$/ {exit}' "$SRC"; }
HELPER="$(pull_fn _pids_by_exe)"
FN="$(pull_fn stop_posix)"
[[ -n "$FN" && -n "$HELPER" ]] || { echo "未能抽出 _pids_by_exe / stop_posix（结构变了？）"; exit 2; }
# Linux 分支（`[[ -d /proc ]]` 到 elif 之间，不含注释行）不得出现 pgrep —— 有 /proc 却用 pgrep -f 就是 SH-7 原缺陷。
# macOS 分支（无 /proc）合法地用 pgrep -f，但必须带转义与锚定（K6 逐条验证传给 pgrep 的模式）。
# Linux 分支（`[[ -d /proc ]]` 到 elif 之间，不含注释行）不得出现 pgrep —— 有 /proc 却用 pgrep -f 就是 SH-7 原缺陷。
# macOS 分支（无 /proc）合法地用 pgrep -f，但必须带转义与锚定（K6 逐条验证传给 pgrep 的模式）。
# 切不出 Linux 分支（函数里根本没有 `[[ -d /proc ]]`）时**不能直接退出**：那正是「回归成不读 /proc 的写法」的形态，
# 在这里 exit 2 会把行为断言挡在后面，报告的是「结构变了」而不是「误杀」。降级为「整个函数都算 Linux 分支」。
if LINUX_BRANCH="$(printf '%s\n' "$HELPER" | awk '/\[\[ -d \/proc \]\]/ {p=1; next} p && /^    elif / {exit} p {print}' | grep -v '^[[:space:]]*#')"; then :; fi
if [[ -z "${LINUX_BRANCH:-}" ]]; then
    LINUX_BRANCH="$(printf '%s\n' "$HELPER" | grep -v '^[[:space:]]*#')"
    echo "    ⚠ _pids_by_exe 里没有 [[ -d /proc ]] 分支判断 —— 整个函数按 Linux 分支检查"
fi
if printf '%s\n' "$LINUX_BRANCH" | grep -q 'pgrep'; then
    bad "_pids_by_exe 的 Linux 分支仍在用 pgrep（应读 /proc/<pid>/exe 做路径精确比较）"
else ok_; fi
if printf '%s\n' "$HELPER" | grep -qF -- 'pgrep -f -- "^${esc}( |\$)"'; then ok_
else bad 'pgrep 模式应为锚定的字面量转义（源码里应有 pgrep -f -- "^${esc}( |\$)"）'; fi
echo "抽出 _pids_by_exe：$(printf '%s\n' "$HELPER" | wc -l) 行；stop_posix：$(printf '%s\n' "$FN" | wc -l) 行"
FN="$HELPER
$FN"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-kill-$$)"; mkdir -p "$W/proc" "$W/bin" "$W/deploy/server"
TARGET="$W/deploy/server/ridgericetalk"
FAKE_PROC="${W}/proc"
# 假 proc：pid → 可执行文件路径。102 模拟「二进制已被原子换装」的运行中进程（readlink 带 ` (deleted)`）
mk_proc() { mkdir -p "$FAKE_PROC/$1"; printf '%s\n' "$2" > "$FAKE_PROC/$1/exe"; }
mk_proc 101 "$TARGET"
mk_proc 102 "$TARGET (deleted)"
mk_proc 103 /usr/bin/tail
mk_proc 104 /usr/bin/vim
mk_proc 105 "$W/deploy/server_old/ridgericetalk"
mk_proc 106 /opt/other-deploy/server/ridgericetalk
BASH_ABS="$(type -P bash)"
# 被测代码的调用形态是 `readlink -f <path>`：$1 是 -f，路径在 $2（本探针第一版判断的是 $1，恒不命中，
# 于是落到真 readlink —— 对普通文件原样返回路径 —— 目标进程全部比对失败，表现为「修过头了」）。
cat > "$W/bin/readlink" <<EOF
#!$BASH_ABS
if [[ "\$2" == */exe && -f "\$2" ]]; then cat "\$2"; exit 0; fi
exec $(type -P readlink) "\$@"
EOF
cat > "$W/bin/pgrep" <<EOF
#!$BASH_ABS
echo "pgrep \$*" >> "\$PGREP_LOG"
[[ "\$1" == "-f" ]] || exit 1
pat="\${@: -1}"
# 各进程的完整命令行（真实系统的 /proc/<pid>/cmdline）
while IFS='|' read -r pid cmd; do
    [[ -z "\$pid" ]] && continue
    [[ "\$cmd" =~ \$pat ]] && echo "\$pid"
done <<'CMDS'
101|SERVEREXE --port 8080
102|SERVEREXE --port 8080
103|tail -f SERVERDIR/logs/x.log
104|vim SERVERDIR/ridgericetalk.conf
105|OLDERVER --port 9000
106|OTHEREXE
CMDS
exit 0
EOF
# 把占位符换成真实路径（单引号 heredoc 里不能展开，故后处理）
sed -i.bak -e "s|SERVEREXE|$TARGET|g" -e "s|SERVERDIR|$W/deploy/server|g" \
           -e "s|OLDERVER|$W/deploy/server_old/ridgericetalk|g" -e "s|OTHEREXE|/opt/other-deploy/server/ridgericetalk|g" "$W/bin/pgrep" && rm -f "$W/bin/pgrep.bak"
chmod +x "$W/bin/readlink" "$W/bin/pgrep"

# 被测函数原文里的 `/proc/` → 假 proc（glob 与路径读取都落到假 proc）。`[[ -d /proc ]]` 保持不动：
# Git Bash 的 /proc 是目录，该判断为真 → 走 Linux 分支，正是 K0-K5 要测的路径。
# 统计改写条数供断言（0 条 = 该实现不走 /proc）。
NPROC="$(printf '%s\n' "$HELPER" | grep -o '/proc/' | wc -l)"
FN_RW="$(printf '%s\n' "$FN" | sed "s|/proc/|$FAKE_PROC/|g")"

run() {
    local rc=0 out=""
    : > "$W/pgrep.log"; : > "$W/killed"
    # 被测函数放进独立脚本执行，而不是在 $(…) 命令替换里 eval：
    # 被测代码用 `done < <(pgrep …)`（进程替换），MSYS 在「命令替换里再开进程替换」时会静默失败
    # （pgrep 根本不被调用、返回空）—— 表现为「谁都没被杀」的假安全。
    # 独立脚本的顶层没有这层嵌套，进程替换正常工作。kill 用包装函数记录，不动任何真实进程。
    cat > "$W/runner.sh" <<RUNNER
#!$BASH_ABS
W='$W'
kill() {
    local sig="\${1#-}" pid; shift
    [[ "\$sig" == "0" ]] && { for pid in "\$@"; do grep -qx -- "\$pid" "\$W/killed" 2>/dev/null && return 1; done; return 0; }
    for pid in "\$@"; do
        [[ "\$sig" == "KILL" ]] && grep -qx -- "\$pid" "\$W/killed" 2>/dev/null && continue   # 已 TERM 过，不重复记
        echo "\$pid" >> "\$W/killed"
    done
    return 0
}
sleep() { :; }
PIDS=(); EXES=('$TARGET')
$FN_RW
stop_posix      # FN_RW 是函数**定义**原文；必须显式调用（只插入定义 = 探针什么都没测，却显得「谁都没被杀」）
echo "STOP_POSIX_RC=\$?"
RUNNER
    chmod +x "$W/runner.sh"
    out="$( PATH="$W/bin:$PATH" PGREP_LOG="$W/pgrep.log" bash "$W/runner.sh" 2>&1 )" || rc=$?
    KILLED="$(sort -u "$W/killed" 2>/dev/null | tr '\n' ' ' | sed 's/ $//')"
    PGREP_CALLS="$(grep -c . "$W/pgrep.log" 2>/dev/null || true)"; PGREP_CALLS="${PGREP_CALLS//[^0-9]/}"; PGREP_CALLS="${PGREP_CALLS:-0}"
    printf '=== stop_posix → rc=%s  被停止=[%s]  pgrep 调用=%s 次  函数内 /proc/ 引用=%s 处 ===\n' "$rc" "$KILLED" "$PGREP_CALLS" "$NPROC"
    printf '%s\n' "$out" | grep -E '^\[cleanup\]' | sed 's/^/    /' | head -3
}
was_killed() { grep -qx -- "$2" "$W/killed" 2>/dev/null && ok_ || bad "$1: pid $2（$3）应被停止"; }
not_killed() { grep -qx -- "$2" "$W/killed" 2>/dev/null && bad "$1: pid $2（$3）不应被杀 —— 违反 CLEAN-GUARD" || ok_; }
exact()      { if [[ "$KILLED" == "$2" ]]; then ok_; else bad "$1: 被停止的应恰为 [$2]，实际 [$KILLED]"; fi; }

run
echo "K0 目标进程必须被停止"
was_killed "K0" 101 "运行中的服务"; was_killed "K0" 102 "二进制已被原子换装的运行中服务"
echo "K1-K3 命令行含该路径、或路径相近的无关进程不得被杀（CLEAN-GUARD）"
not_killed "K1" 103 "tail -f 日志文件"; not_killed "K2" 104 "vim 配置文件"
not_killed "K3" 105 "server_old 目录的同名二进制"; not_killed "K3b" 106 "另一个部署目录的同名二进制"
echo "K4 Linux 上进程发现走 /proc 精确比较，不再用 pgrep -f"
if [[ "$NPROC" -gt 0 ]]; then
    [[ "$PGREP_CALLS" -eq 0 ]] && ok_ || bad "K4: 有 /proc 时不应调用 pgrep -f（调用了 $PGREP_CALLS 次）"
else
    bad "K4: stop_posix 不读 /proc/<pid>/exe —— Linux 上只能靠 pgrep -f，无法做可执行文件精确比较"
fi
exact "K5 合计" "101 102"

echo "K6 macOS 分支（无 /proc）：模式必须是字面量并锚定到命令行开头（本机无法真测 pgrep 行为，只验证传给 pgrep 的模式）"
# 把 helper 里的 `[[ -d /proc ]]` 改成恒假，强制走 pgrep 分支；pgrep 桩只回显收到的模式。
# 路径覆盖全部 ERE 元字符 + 反斜杠：bash 的 =~ 即 ERE，与 pgrep -f 同一语义。
# （SH-7 修复过程中这一段抓到两个我自己引入的 bug：连写 ${var//\}/\\} 在 bash 里解析有歧义，
#  路径末尾多出一个 "}"；case 模式写成 '\\' 匹配不到单个反斜杠，含反斜杠的路径生成非法正则。）
HELPER_NW="$(printf '%s\n' "$HELPER" | sed 's/\[\[ -d \/proc \]\]/false/')"
k6() { # k6 <path> <cmdline> <match|no> <说明>
    local pat r
    pat="$( ( pgrep() { printf '%s\n' "${@: -1}"; }; readlink() { echo "readlink must not be called" >&2; return 1; }; eval "$HELPER_NW"; _pids_by_exe "$1" ) 2>/dev/null | head -1 )"
    [[ -n "$pat" ]] || { bad "K6: 未能进入 macOS 分支（pgrep 桩未被调用）"; return; }
    [[ "$pat" == '^'*'( |$)' ]] || { bad "K6: 模式应锚定为 ^…( |$)，实际 [$pat]"; return; }
    if r="$( [[ "$2" =~ $pat ]] && echo match || echo no )" 2>/dev/null; then :; else r=invalid; fi
    if [[ "$r" == "$3" ]]; then ok_; else bad "$4: <$2> → $r（期望 $3）  模式=$pat"; fi
}
for P in '/opt/my.app[1]/ridge$rice^talk+x{y}' '/opt/a|b(c)d*e?f' '/usr/local/bin/ridgericetalk++' 'C:\rrt\x' '/opt/ridgericetalk'; do
    printf '    %-40s 模式: %s\n' "$P" "$( ( pgrep() { printf '%s\n' "${@: -1}"; }; eval "$HELPER_NW"; _pids_by_exe "$P" ) 2>/dev/null | head -1 )"
    k6 "$P" "$P --port 8080"            match  "K6a 应匹配以该路径启动的进程"
    k6 "$P" "$P"                        match  "K6a2 应匹配命令行只有该路径的进程"
    k6 "$P" "vim $P.conf"               no     "K6b 不应匹配命令行中间含该路径的 vim"
    k6 "$P" "tail -f $P/logs/a.log"     no     "K6b2 不应匹配 tail -f"
    k6 "$P" "${P}x"                     no     "K6c 不应匹配更长文件名的前缀进程"
    k6 "$P" "/opt/other$(basename "$P")" no    "K6d 不应匹配别的目录下的同名二进制（锚定 ^）"
done
# 元字符必须是字面量：把路径里的 . 换成别的字符后不应再匹配
k6 '/opt/my.app[1]/ridge$rice^talk+x{y}' '/opt/myXapp1]/ridge$rice^talk+x{y}' no "K6e 元字符不得被当通配符"

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ kill-server 精确匹配 PASS"
exit "$FAIL"
