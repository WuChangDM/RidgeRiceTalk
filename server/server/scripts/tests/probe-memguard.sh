#!/usr/bin/env bash
# 回归探针（复审 SH-5）：rrt_go_build_memguard 的 OOM 判定 —— 只采信「本次构建期间新增」的内核日志。
#
# 被测函数原文从 deploy-embedded.sh 抽出；go / dmesg 用桩替代（PATH 前置假命令）。
# 假 dmesg 的切换时机：被测函数在构建**前**取一次游标，构建失败后再读 —— 桩用「go 是否已被
# 调用过」区分这两次：未调用 → 返回 BEFORE 快照；已调用 → 返回 AFTER 快照。
#
# 场景（旧实现 `dmesg | tail -n 50` 不看时间，在 P3/P4/P5 上误诊）：
#   P1 编译输出自带 OOM 签名            → 判 OOM
#   P2 dmesg 在构建期间新增 OOM 记录     → 判 OOM（真正的本次 OOM）
#   P3 dmesg 里只有构建**之前**的 OOM    → 不判 OOM
#   P4 非 OOM 失败 + dmesg 有旧 OOM      → 不判 OOM，原样透传真实原因
#   P5 编译成功                          → 永不判 OOM
#   P6 环形缓冲区绕回（dmesg 行数变少）  → 游标失效，不采信旧记录
#   P7 没有 dmesg 命令                   → 不崩，只靠输出签名判定
#   P8 dmesg 存在但读不了（非 root）      → 不崩，只靠输出签名判定
# 用法：bash probe-memguard.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0; SKIP=0
ok_()   { PASS=$((PASS+1)); }
bad()   { FAIL=$((FAIL+1)); echo "  ❌ $*"; }
skip_() { SKIP=$((SKIP+1)); echo "  ⚠ 跳过：$*"; }
FN="$(awk '/^    rrt_go_build_memguard\(\) \{/ {p=1} p {print} p && /^    \}$/ {exit}' "$SRC")"
[[ -n "$FN" ]] || { echo "未能抽出 rrt_go_build_memguard（缩进/函数名变了？）"; exit 2; }
# 旧实现不得残留（只看代码行：修复说明的注释里会引用旧写法，不算）
printf '%s\n' "$FN" | grep -vE '^[[:space:]]*#' | grep -q 'tail -n 50' \
    && bad "旧实现 dmesg | tail -n 50 仍在（不看时间的 OOM 判定）" || ok_
printf '%s\n' "$FN" | grep -vE '^[[:space:]]*#' | grep -q 'dmesg_before' \
    && ok_ || bad "被测函数里没有 dmesg_before 游标（SH-5 未修？）"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-memguard-$$)"; mkdir -p "$W/bin" "$W/nodmesg"
cat > "$W/bin/dmesg" <<'EOF'
#!/usr/bin/env bash
echo x >> "${DMESG_TOUCHED:-/dev/null}"   # 留痕：供「没有 dmesg 的机器」场景断言 dmesg 确实未被调用
[[ "${DMESG_FAIL:-0}" == 1 ]] && { echo "dmesg: read kernel buffer failed: Operation not permitted" >&2; exit 1; }
n="$(cat "$GO_CALLS" 2>/dev/null || true)"
if [[ -z "$n" ]]; then cat "$DMESG_BEFORE"; else cat "${DMESG_AFTER:-/dev/null}"; fi
EOF
cat > "$W/bin/go" <<'EOF'
#!/usr/bin/env bash
echo 1 >> "$GO_CALLS"
case "$GO_MODE" in
    ok)        echo "compiled fine"; exit 0 ;;
    oom_out)   echo "signal: killed"; exit 1 ;;
    oom_137)   echo "exit status 137"; exit 1 ;;
    other)     echo "/usr/bin/ld: cannot find -lopus"; exit 1 ;;
    diskfull)  echo "write .cache/go-build/xx: no space left on device"; exit 1 ;;
    *)         echo "PROBE BUG: unknown GO_MODE=$GO_MODE" >&2; exit 99 ;;
esac
EOF
chmod +x "$W/bin/dmesg" "$W/bin/go"
# 「没有 dmesg 的机器」的模拟方式：被测函数判断 dmesg 是否可用只有一个探测点 `command -v dmesg`。
# 这里在子 shell 里定义同名函数 command()：只拦截 `-v dmesg`（返回 127），其余参数原样转给内建。
# 为什么不用精简 PATH：MSYS 程序依赖 /usr/bin/msys-2.0.dll，拷到裸目录跑不起来，在 Windows 上
# 构造「不含 dmesg 的 PATH」是在跟运行时较劲（本探针第一版因此 rc=127）。拦截探测点与平台无关。
# 自检：PATH 里确实没有名为 dmesg 的**可执行文件**能绕过该拦截（假 dmesg 在 $W/bin，本场景不进 PATH）。
STUBS='info() { echo "[INFO] $*"; }; ok() { echo "[OK] $*"; }; warn() { echo "[WARN] $*"; }; fail() { echo "[FAIL] $*"; }; C_RED=""; C_RESET="";'

run() { # run <label> <go_mode> <dmesg_before> <dmesg_after> [dmesg_fail] → LAST_RC / LAST_OUT
    local label="$1" mode="$2" before="$3" after="$4" dfail="${5:-0}" rc=0 out=""
    # 空串必须是 0 字节：`printf '%b\n' ""` 会写出 1 个换行 —— 那是「1 行空日志」，游标会变成 1。
    # （本探针第一版就在这里栽了：P2 的「构建前无 OOM」被写成 1 个空行，游标=1，新增的那行永远读不到。）
    if [[ -n "$before" ]]; then printf '%b\n' "$before" > "$W/before"; else : > "$W/before"; fi
    if [[ -n "$after"  ]]; then printf '%b\n' "$after"  > "$W/after";  else : > "$W/after";  fi
    : > "$W/calls"
    out="$( (
        export PATH="$W/bin:$PATH" GO_MODE="$mode" GO_CALLS="$W/calls" DMESG_BEFORE="$W/before" DMESG_AFTER="$W/after" DMESG_FAIL="$dfail"
        eval "$STUBS"; eval "$FN"
        rrt_go_build_memguard go build -o x ./cmd/server
    ) 2>&1 )" || rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    printf '=== %-42s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|FAIL|INFO)\]|PROBE BUG' | sed 's/^/    /' | head -3
}
is_oom()    { if printf '%s' "$LAST_OUT" | grep -q '内存不足'; then ok_; else bad "$1: 应判 OOM"; fi; }
not_oom()   { if printf '%s' "$LAST_OUT" | grep -q '内存不足'; then bad "$1: 不应判 OOM（出现了「内存不足」）"; else ok_; fi; }
rc_is()     { if [[ "$LAST_RC" -eq "$1" ]]; then ok_; else bad "期望 rc=$1 实际 $LAST_RC"; fi; }
shows_out() { if printf '%s' "$LAST_OUT" | grep -qF -- "$1"; then ok_; else bad "应原样透传编译输出: $1"; fi; }
no_bug()    { if printf '%s' "$LAST_OUT" | grep -q 'PROBE BUG'; then bad "探针自身参数错误"; fi; }
OOMLINE='[Sat Dec  6 10:00:00 2026] Out of memory: Killed process 455287 (compile) total-vm:12000000kB, anon-rss:1900000kB'

echo "P1 编译输出自带 OOM 签名 → 判 OOM"
run "P1 signal: killed"           oom_out  "$OOMLINE" "$OOMLINE"; is_oom "P1";  rc_is 1; no_bug
run "P1b exit status 137 文本"    oom_137  ""         "";         is_oom "P1b"; rc_is 1; no_bug

echo "P2 dmesg 在构建期间新增 OOM → 判 OOM（编译输出本身没有 OOM 字样）"
run "P2 构建前无、构建后新增"     other    ""         "$OOMLINE"; is_oom "P2"; shows_out "cannot find -lopus"; rc_is 1

echo "P3 dmesg 里只有构建之前的 OOM → 不判 OOM（旧实现在此误诊）"
run "P3 构建前有、构建后无新增"   other    "$OOMLINE" "$OOMLINE"; not_oom "P3"; shows_out "cannot find -lopus"; rc_is 1

echo "P4 非 OOM 失败 + dmesg 有旧 OOM → 不判 OOM，原样透传真实原因"
run "P4 磁盘满 + 旧 OOM 记录"     diskfull "$OOMLINE" "$OOMLINE"; not_oom "P4 磁盘满"; shows_out "no space left on device"; rc_is 1

echo "P5 编译成功 → 永不判 OOM"
run "P5 成功 + dmesg 有旧 OOM"    ok       "$OOMLINE" "$OOMLINE"; not_oom "P5"; rc_is 0

echo "P6 环形缓冲区绕回（dmesg 行数变少）→ 游标失效，不采信旧记录"
MANY=""; for i in $(seq 1 60); do MANY+="[    0.000000] boot line $i\n"; done
run "P6 绕回"                     other    "${MANY}${OOMLINE}" "x\ny\n$OOMLINE"; not_oom "P6"; rc_is 1

echo "P8 dmesg 存在但读不了（非 root，dmesg_restrict=1）→ 不崩，只靠输出签名"
run "P8a 读不了 + 输出带 OOM 签名" oom_out  "" "" 1; is_oom "P8a"; rc_is 1
run "P8b 读不了 + 非 OOM 失败"    other    "" "" 1; not_oom "P8b"; shows_out "cannot find -lopus"; rc_is 1

echo "P7 没有 dmesg 命令 → 不崩，只靠输出签名"
run_nodmesg() { # run_nodmesg <go_mode>
    local mode="$1" rc=0 out=""
    : > "$W/calls"; : > "$W/dmesg_touched"
    out="$( (
        export PATH="$W/bin:$PATH" GO_MODE="$mode" GO_CALLS="$W/calls" DMESG_TOUCHED="$W/dmesg_touched"
        command() { if [[ "${1:-}" == "-v" && "${2:-}" == dmesg ]]; then return 127; fi; builtin command "$@"; }
        # 自检：拦截后探测必须失败；并且假 dmesg 的确存在（否则这个场景测不出「有 dmesg 但被当成没有」之外的东西）
        command -v dmesg >/dev/null 2>&1 && { echo "PROBE ENV: dmesg 拦截失效"; exit 98; }
        [[ -x "$W/bin/dmesg" ]] || { echo "PROBE ENV: 假 dmesg 不存在"; exit 97; }
        eval "$STUBS"; eval "$FN"
        rrt_go_build_memguard go build -o x ./cmd/server
    ) 2>&1 )" || rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    printf '=== %-42s → rc=%s ===\n' "P7 $mode" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|FAIL|INFO)\]|PROBE' | sed 's/^/    /' | head -2
}
run_nodmesg oom_out
if printf '%s' "$LAST_OUT" | grep -q 'PROBE ENV'; then skip_ "无法模拟「没有 dmesg」"; else
    is_oom "P7a 无 dmesg、输出带 OOM 签名"; rc_is 1; no_bug
    # 必须真的没调过 dmesg：游标为空 → 走「只靠输出签名」分支
    [[ ! -s "$W/dmesg_touched" ]] && ok_ || bad "P7a: 不应调用 dmesg"
fi
run_nodmesg other
if printf '%s' "$LAST_OUT" | grep -q 'PROBE ENV'; then skip_ "无法模拟「没有 dmesg」"; else
    not_oom "P7b 无 dmesg、非 OOM 失败"; shows_out "cannot find -lopus"; rc_is 1; no_bug
fi

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP"
[[ "$FAIL" -eq 0 ]] && echo "✅ OOM 判定 PASS（只采信本次构建期间新增的内核日志）"
exit "$FAIL"
