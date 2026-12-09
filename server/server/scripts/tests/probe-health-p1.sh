#!/usr/bin/env bash
# 回归探针（DES-20261205-01 §6 P1）：健康轮询的「启动期依赖下载」放宽窗口。
#
# 缺陷（本探针必须能复现，先红后绿）：健康轮询固定 180s（90×2s）。
# 服务端在 RRT_EMBEDDED_DEPS=true 且 third_party 缺 FFmpeg 时启动后**先同步下载**再监听
# API（实测 2C2G 低带宽 20+ 分钟）→ 固定窗口必超时 → 部署报 FAIL（假失败，服务本身没坏）。
# 修复后：日志显示 [thirdparty] downloading 且进程存活 → 窗口放宽到 RRT_HEALTH_TIMEOUT
# （默认 1800s）并打印进度提示；无下载迹象时 180s 照旧判死（不变量保留）。
#
# 被测对象：deploy-embedded.sh 里健康轮询段的**原文**（按锚点抽取，不手抄）。
# health_probe 用桩（可控的真假）；sleep 桩零耗时让长窗口秒级跑完；kill -0 按进程表回答。
# 用法：bash probe-health-p1.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# 抽取：只抽「循环 + 窗口常量」段（`_HEALTH_BASE_MAX=` 起到循环的 `done`）。
# 不带 health_probe/deps_downloading 的函数定义 —— 否则 eval 会用真源定义**覆盖探针的桩**
# （第一版就因此全假绿：桩被覆盖后真 curl 命中了本机 8080 上恰好运行着的服务）。
S="$(grep -n '^_HEALTH_BASE_MAX=' "$SRC" | cut -d: -f1)"
E="$(awk -v s="$S" 'NR>s && /^done$/ {print NR; exit}' "$SRC")"
[[ -n "$S" && -n "$E" ]] || { echo "未能抽出健康轮询段（结构变了？）"; exit 2; }
LOOP="$(sed -n "${S},${E}p" "$SRC")"
printf '%s\n' "$LOOP" | grep -q 'health_probe' || { echo "抽出的段不含 health_probe 调用（抽取错位）"; exit 2; }
printf '%s\n' "$LOOP" | grep -q 'deps_downloading' || { echo "抽出的段不含 deps_downloading 调用（修复丢失？）"; exit 2; }
# 抽取失败分支的第一行（确认文案随 P1 更新）
FAIL_LINE="$(grep -n '健康检查未通过' "$SRC" | head -1)"
echo "抽出轮询段 L${S}-L${E}（$(printf '%s\n' "$LOOP" | wc -l) 行）"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-hp1-$$)"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/logs"
BASH_ABS="$(type -P bash)"

# run <label> <probe结果序列(逗号分隔 0/1)> <进程存活序列> <日志文件内容> <RRT_HEALTH_TIMEOUT或空>
# → LAST_READY / LAST_ITERS / LAST_OUT
run() {
    local label="$1" probe_seq="$2" alive_seq="$3" log_content="$4" timeout_env="$5"
    printf '%s\n' "$log_content" > "$W/logs/server.log"
    : > "$W/hints.txt"
    local out rc=0
    out="$( (
        set -u
        SERVER_PID="4242"
        LOG_FILE="$W/logs/server.log"
        HEALTH_URL="http://127.0.0.1:8080/api/health"
        _ALIVE_IDX=0; _ALIVE_SEQ="$alive_seq"
        alive_at() { local want; want="$(printf '%s' "$_ALIVE_SEQ" | cut -d, -f$((_ALIVE_IDX + 1)))"; _ALIVE_IDX=$((_ALIVE_IDX + 1)); [[ "$want" != "0" ]]; }
        kill() { if [[ "$1" == "-0" ]]; then alive_at; else return 0; fi; }
        # sleep 桩：零耗时；第 1 参数是秒数
        sleep() { :; }
        # health_probe 桩：按序列出 0（成功）/1（失败）
        _PROBE_IDX=0; _PROBE_SEQ="$probe_seq"
        health_probe() { local want; want="$(printf '%s' "$_PROBE_SEQ" | cut -d, -f$((_PROBE_IDX + 1)))"; _PROBE_IDX=$((_PROBE_IDX + 1)); [[ "$want" == "0" ]]; }
        # deps_downloading 桩：与真源同一日志形态判定（对 LOG_FILE 内容 grep）
        deps_downloading() { grep -qE '\[thirdparty\] (FFmpeg|LiveKit) not found, downloading|downloaded [0-9]+\.[0-9]/' "$LOG_FILE" 2>/dev/null; }
        info() { printf '%s\n' "$*" >> "$W/hints.txt"; }
        [[ -n "$timeout_env" ]] && export RRT_HEALTH_TIMEOUT="$timeout_env"
        eval "$LOOP"
        echo "READY=$READY ITERS=$i"
    ) 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"
    printf '=== %-56s → %s ===\n' "$label" "$(printf '%s\n' "$out" | tail -1)"
    if [[ $rc -ne 0 ]]; then echo "    [子shell异常] $(printf '%s' "$out" | head -2 | tr '\n' '|')"; fi
}
ready()    { printf '%s' "$LAST_OUT" | grep -q 'READY=true' && ok_ || bad "$1: 应 READY=true"; }
notready() { printf '%s' "$LAST_OUT" | grep -q 'READY=false' && ok_ || bad "$1: 应 READY=false"; }
hinted()   { grep -q "$2" "$W/hints.txt" 2>/dev/null && ok_ || bad "$1: 提示应包含 [$2]"; }
no_hint()  { grep -qF "$2" "$W/hints.txt" 2>/dev/null && bad "$1: 不应出现 [$2]" || ok_; }
# 迭代数从输出取
iters() { local n; n="$(printf '%s' "$LAST_OUT" | grep -oE 'ITERS=[0-9]+' | grep -oE '[0-9]+')"; [[ "$n" == "$2" ]] && ok_ || bad "$1: 迭代数应 $2 实际 ${n:-?}"; }

LOG_DL='INFO [thirdparty] FFmpeg not found, downloading for linux_amd64
INFO [thirdparty] downloaded 10.0/39.9 MiB'
LOG_PLAIN='INFO server starting...'

echo "H1 快速就绪：第 3 次探测成功 → READY，无下载提示"
run "H1" "1,1,0" "1,1,1,1,1" "$LOG_PLAIN" ""
ready "H1"; iters "H1" 3; no_hint "H1 无下载提示" "正在首次启动下载"

echo "H2 无下载迹象 + 一直失败 → 基础窗口 180s 判死（不变量：90×2s）"
run "H2" "$(printf '1,%.0s' {1..91})0" "1,1" "$LOG_PLAIN" ""
notready "H2"; iters "H2" 90; no_hint "H2" "正在首次启动下载"

echo "H3 日志显示下载中 + 进程活 → 超过 90 轮不判死，打印提示，最终就绪"
# 真源提示节奏：首轮放宽提示在 i=90（基础窗口满），此后每 15 轮（_HEALTH_HINT_EVERY）
# 打一次进度 —— 即 i=105、120…。121 轮失败后第 122 次成功，覆盖 i=105 的进度提示。
run "H3" "$(printf '1,%.0s' {1..121})0" "$(printf '1,%.0s' {1..122})" "$LOG_DL" ""
ready "H3"; iters "H3" 122; hinted "H3 打印放宽提示" "正在首次启动下载"; hinted "H3 有已等待进度（i=105）" "仍在下载运行时依赖"

echo "H4 下载中但进程死了 → 立即判死（不空等）"
# 探测一直失败；进程在第 95 轮死亡
run "H4" "$(printf '1,%.0s' {1..99})0" "$(printf '1,%.0s' {1..94})0" "$LOG_DL" ""
notready "H4"
n="$(printf '%s' "$LAST_OUT" | grep -oE 'ITERS=[0-9]+' | grep -oE '[0-9]+')"
[[ "${n:-0}" -le 95 ]] && ok_ || bad "H4: 进程死亡后应在 ≤95 轮内退出循环，实际 ${n:-?}"

echo "H5 放宽窗口有上限：RRT_HEALTH_TIMEOUT=240（240s→120 轮）"
# 120 轮全部失败 → 退出循环判死
run "H5" "$(printf '1,%.0s' {1..120})0" "$(printf '1,%.0s' {1..121})" "$LOG_DL" "240"
notready "H5"; iters "H5" 120

echo "H6 失败分支文案随 P1 更新（真源断言，不抽原文）"
if grep -q '仍在下载运行时依赖' "$SRC" && grep -q '超时或服务进程已退出' "$SRC"; then ok_
else bad "H6: 失败分支应区分「下载中窗口用尽」与「普通超时」两种文案"; fi
# 下载中的专属文案必须存在（真源原文是「等待窗口 RRT_HEALTH_TIMEOUT=…s 已用完」）
grep -q '已用完' "$SRC" && grep -q 'RRT_HEALTH_TIMEOUT' "$SRC" && ok_ || bad "H6b: 缺少下载中超时的专属文案"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ 健康轮询 P1 放宽窗口 PASS"
exit "$FAIL"
