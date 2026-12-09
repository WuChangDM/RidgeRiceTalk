#!/usr/bin/env bash
# 回归探针：kill-server.sh 的 POSIX 分支（审计 E-11 修复 + SH-7 重构后的回归守卫）。
# 从真文件抽取三段原文执行（不手抄）：
#   COLLECT  「默认目标收集」段（无参调用：pid 文件核实 + 本目录无后缀二进制）
#   HELPER   _pids_by_exe（SH-7 后的进程发现：/proc/<pid>/exe 精确比较，剥 " (deleted)"）
#   STOP     stop_posix（先收集、剔除自身、逐个精确 kill）
# 不变量（CLEAN-GUARD 纪律 + 修复目标）：
#   K1 无参调用：Linux 默认目标 = 本目录无后缀二进制 ridgericetalk（此前 glob *.exe 空 → 空操作假成功）
#   K2 pid 文件指向本目录二进制的进程 → 纳入；二进制已被原子换装（exe 带 " (deleted)"）→ 仍纳入
#   K3 pid 文件被篡改（指向别的可执行文件 / init / 非数字）→ **绝不**纳入目标
#   K4 目标进程被停、无关进程不受影响
#   K5 目标进程杀不掉（kill -0 仍存活）→ remaining>0，返回非 0（不假报成功）
#   K6 无任何目标在运行 → 干净返回 0，不误报
#   K7 --pid 显式传入仍有效（既有行为不回归）
# 模拟方式：被测代码里的 /proc/ 引用被**受控改写**为探针的假 proc 目录（$RRT_FAKEPROC，
# 每个存活进程一个 <pid>/exe 文本文件，内容 = 该进程的可执行文件路径，" (deleted)" 原样保留）；
# readlink -f <假proc路径> 的桩 = cat 该文件（与真 readlink 原样保留后缀一致）。
# 被测代码含进程替换（done < <(…)），不能在 $( ) 命令替换里跑（MSYS 静默失败 —— 见
# probe-kill-exact.sh 头注释），因此写进独立 runner 脚本执行。kill 用函数桩记录，不动真实进程。
# 用法：bash probe-kill-server.sh <path-to-kill-server.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/kill-server.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# —— 抽取三段真代码 ——
S1="$(grep -n '^if \[\[ \${#EXES\[@\]} -eq 0 && \${#PIDS\[@\]} -eq 0 \]\]; then' "$SRC" | cut -d: -f1)"
E1="$(awk -v s="$S1" 'NR>s && /^echo "\[cleanup\] exe targets/ {print NR-1; exit}' "$SRC")"
COLLECT="$(sed -n "${S1},${E1}p" "$SRC")"
S2="$(grep -n '^stop_posix() {' "$SRC" | cut -d: -f1)"
E2="$(awk -v s="$S2" 'NR>s && /^\}$/ {print NR; exit}' "$SRC")"
STOP="$(sed -n "${S2},${E2}p" "$SRC")"
S3="$(grep -n '^_pids_by_exe() {' "$SRC" | cut -d: -f1)"
E3="$(awk -v s="$S3" 'NR>s && /^\}$/ {print NR; exit}' "$SRC")"
HELPER="$(sed -n "${S3},${E3}p" "$SRC")"
[[ -n "$COLLECT" && -n "$STOP" && -n "$HELPER" ]] || { echo "extract: 未抽齐三段（COLLECT/STOP/HELPER），源码结构变了？"; exit 2; }
printf '%s\n' "$COLLECT" | grep -q 'storage/server.pid' || { echo "extract: collect segment missing pid branch"; exit 2; }
printf '%s\n' "$STOP"    | grep -q '剔除本脚本自身'   || { echo "extract: stop_posix missing self-exclusion"; exit 2; }
printf '%s\n' "$HELPER"  | grep -q 'deleted'         || { echo "extract: _pids_by_exe missing (deleted) strip"; exit 2; }

# 受控改写（只换路径字面量，不改控制流；命中数自检防静默失效）
N_COLLECT="$(printf '%s\n' "$COLLECT" | grep -c '/proc/')"
N_HELPER="$(printf '%s\n' "$HELPER" | grep -c '/proc/')"
COLLECT_RW="$(printf '%s\n' "$COLLECT" | sed 's|/proc/|$RRT_FAKEPROC/|g')"
HELPER_RW="$(printf '%s\n' "$HELPER" | sed 's|/proc/|$RRT_FAKEPROC/|g')"
echo "抽取并改写：COLLECT /proc/ 引用 $N_COLLECT 处，HELPER $N_HELPER 处（都应 ≥1，否则改写没落在被测代码上）"
[[ "$N_HELPER" -ge 1 ]] || { echo "HELPER 里没有 /proc/ 引用 —— 不是 SH-7 后的实现？"; exit 2; }

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-kill-$$)"; rm -rf "$W"; mkdir -p "$W/server/storage" "$W/bin" "$W/fakeproc"
trap 'rm -rf "$W"' EXIT
DEPLOYED="$W/server/ridgericetalk"
BASH_ABS="$(type -P bash)"

# 抽取代码落盘（不经 heredoc，避免反引号/展开类陷阱），runner 里 source
printf '%s\n' "$COLLECT_RW" > "$W/collect.sh"
printf '%s\n' "$STOP"       > "$W/stop.sh"
printf '%s\n' "$HELPER_RW"  > "$W/helper.sh"

# macOS 分支用的 pgrep 桩（本机 /proc 存在时走不到；仅兜底）
cat > "$W/bin/pgrep" <<'EOF'
#!/usr/bin/env bash
pat="${!#}"
while read -r pid exe rest; do
    [[ -z "$pid" ]] && continue
    cmdline="$exe $rest"
    [[ "$cmdline" == *"$pat"* ]] && echo "$pid"
done < "$FAKE_PROCS"
exit 0
EOF
chmod +x "$W/bin/pgrep"

run() { # run <label> <procs-file-content> <pid-file-content|""> [args...]  → sets LAST_*
    local label="$1" procs="$2" pidfile="$3"; shift 3
    printf '%s\n' "$procs" > "$W/procs"
    # 依进程表重建假 proc：<pid>/exe 文本文件，内容 = 可执行文件路径
    rm -rf "$W/fakeproc"; mkdir -p "$W/fakeproc"
    local pid exe
    while read -r pid exe; do
        [[ -z "${pid:-}" ]] && continue
        mkdir -p "$W/fakeproc/$pid"
        printf '%s\n' "$exe" > "$W/fakeproc/$pid/exe"
    done < "$W/procs"
    if [[ -n "$pidfile" ]]; then printf '%s' "$pidfile" > "$W/server/storage/server.pid"; else rm -f "$W/server/storage/server.pid"; fi
    : > "$W/kill.log"
    # 独立 runner：顶层执行（进程替换可用）；kill/readlink/sleep 用函数桩
    cat > "$W/runner.sh" <<RUNNER
#!$BASH_ABS
set -e
export RRT_FAKEPROC='$W/fakeproc'
DEFAULT_SERVER_DIR='$W/server'
SCRIPT_DIR='$W/server/scripts'
export FAKE_PROCS='$W/procs' KILL_LOG='$W/kill.log'
readlink() { # readlink -f <假proc路径> → cat 内容（原样保留 " (deleted)"，与真实 readlink 一致）
    if [[ "\$2" == "\$RRT_FAKEPROC"/* && -f "\$2" ]]; then cat "\$2"; else command readlink "\$@"; fi
}
kill() { # kill 桩：从假 proc 删目录 = 进程消失；IMMORTAL_PID 杀不掉
    local sig="\$1" pid="\$2"
    if [[ "\$sig" == "-0" ]]; then
        [[ -d "\$RRT_FAKEPROC/\$pid" ]] && return 0 || return 1
    fi
    [[ "\$pid" == "\${IMMORTAL_PID:-}" ]] && return 0
    rm -rf "\$RRT_FAKEPROC/\$pid"
    echo "\$pid" >> "\$KILL_LOG"; return 0
}
sleep() { :; }
PIDS=(); EXES=()
while [[ \$# -gt 0 ]]; do
    case "\$1" in
        --exe) EXES+=("\$2"); shift 2 ;;
        --pid) shift; while [[ \$# -gt 0 && "\$1" != --* ]]; do PIDS+=("\$1"); shift; done ;;
        *) echo "unknown arg \$1"; exit 2 ;;
    esac
done
source '$W/helper.sh'
source '$W/collect.sh'
echo "TARGETS pids=[\${PIDS[*]:-}] exes=[\${EXES[*]:-}]"
source '$W/stop.sh'
stop_posix
RUNNER
    chmod +x "$W/runner.sh"
    local out rc=0
    out="$( PATH="$W/bin:$PATH" bash "$W/runner.sh" "$@" 2>&1 )" || rc=$?
    printf '=== %-52s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E 'TARGETS|\[cleanup\]|skipped' | sed 's/^/    /' | head -8
    LAST_OUT="$out"; LAST_RC="$rc"; LAST_KILLED="$(tr '\n' ' ' < "$W/kill.log" 2>/dev/null)"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
killed() { [[ "$LAST_KILLED" == *"$1"* ]] && ok_ || bad "应已停 pid $1（实际停: [$LAST_KILLED]）"; }
spared() { [[ "$LAST_KILLED" != *"$1"* ]] && ok_ || bad "不应停 pid $1（实际停: [$LAST_KILLED]）"; }
rc0() { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望 rc=0 实际 $LAST_RC"; }
rcnz() { [[ "$LAST_RC" -ne 0 ]] && ok_ || bad "期望 rc≠0 实际 $LAST_RC"; }

echo "K1 无参 + 运行中的已部署二进制 → 被停（此前空操作假成功）"
run "K1" "4242 $DEPLOYED" ""
has "exes=[$DEPLOYED]"; killed 4242; has 'remaining target processes: 0'; rc0

echo "K2 pid 文件指向本目录二进制 → 纳入；二进制已被原子换装（exe 带 \" (deleted)\"）→ 仍纳入"
run "K2a pid 文件 + exe 匹配" "4242 $DEPLOYED" "4242"
has "pids=[4242]"; killed 4242; rc0
run "K2b pid 文件 + exe 带 (deleted)（升级换装后）" "4242 $DEPLOYED (deleted)" "4242"
has "pids=[4242]"; killed 4242; rc0

echo "K3 pid 文件不可信 → 绝不纳入"
run "K3a pid 文件被写成 1（init）" "1 /sbin/init" "1"
spared 1; has 'skipped'; rc0
run "K3b pid 文件指向别的程序（vim）" "777 /usr/bin/vim" "777"
spared 777; has 'skipped'; rc0
run "K3c pid 文件非数字内容" "" "not-a-pid"
has "pids=[] "; rc0
run "K3d pid 文件指向已死进程" "" "999"
# 死进程：[[ -e /proc/999/exe ]] 为假 → _ExeOfPid 空 → 走 stale pid 文件的 skipped 分支（与真机 Linux 一致）
has "pids=[] "; has 'stale pid file ignored'; spared 999; rc0

echo "K4 停进程只打进程表里的目标"
run "K4a 进程表仅含目标" "4242 $DEPLOYED" ""
killed 4242; lacks "REMAINING"; rc0
run "K4b 无关进程 → 不受影响" "4242 $DEPLOYED
5555 /usr/bin/tail" ""
killed 4242; spared 5555; rc0

echo "K5 目标拒绝退出（kill -0 仍活）→ remaining>0，非 0（不假报成功）"
export IMMORTAL_PID=9999
run "K5" "9999 $DEPLOYED" ""
has 'REMAINING pid=9999'; has 'remaining target processes: 1'; rcnz
unset IMMORTAL_PID

echo "K6 无任何目标在运行 → 干净返回 0，不误报"
run "K6" "" ""
has 'targets matched: 0'; has 'remaining target processes: 0'; rc0

echo "K7 --pid 显式传入仍有效（既有行为不回归）"
run "K7" "31337 /usr/local/bin/other" "" --pid 31337
killed 31337; rc0

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ kill-server.sh POSIX 分支 PASS"
exit "$FAIL"
