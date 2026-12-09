#!/usr/bin/env bash
# 回归探针：deploy-embedded.sh 的 LiveKit 可用性探测（审计 E-14）。
# 从真文件抽取整段，在 set -euo pipefail 下用假 curl / 假 sleep 驱动。
# 不变量：
#   L1 端口在听（curl 返回非 7/28）→ OK「语音服务可用」，不产生 WARN
#   L2 端口不在听（恒 rc=7）→ WARN，**脚本不因 set -e 中止**（curl 必返回非 0），35 次轮询
#   L3 超时 + 日志含 'binary not found'     → 给出「没找到二进制」的针对性原因
#   L4 超时 + 日志含 'failed to download'    → 给出「下载失败」原因
#   L5 超时 + 日志含 'max restart attempts'  → 给出「反复崩溃」原因
#   L6 超时 + 日志含 'auto-start disabled'   → 给出「按配置未自动启动」，并说明可忽略
#   L7 超时 + 无可识别日志行                 → 给出 grep 排查指引
#   L8 正常路径轮询次数 < 35（一听到就 break，不空等）
# 用法：bash probe-livekit.sh <path-to-deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

S="$(grep -n '^# DES-20261205-01 S6（审计 E-14）：LiveKit 可用性探测' "$SRC" | cut -d: -f1)"
E="$(awk -v s="$S" 'NR>s && /^# 部署收尾自检（N27）/ {print NR-3; exit}' "$SRC")"   # fi 行 = 标题行 - 3（空行、# ====、# ====）
[[ -n "$S" && -n "$E" && "$E" -gt "$S" ]] || { echo "anchors not found S=$S E=$E"; exit 2; }
BLOCK="$(sed -n "$((S-1)),${E}p" "$SRC")"
printf '%s\n' "$BLOCK" | grep -q '^info "探测 LiveKit'      || { echo "extract: missing start"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q 'curl -s -o /dev/null'      || { echo "extract: missing curl probe"; exit 2; }
printf '%s\n' "$BLOCK" | tail -1 | grep -q '^fi$'            || { echo "extract: block does not end at fi"; exit 2; }

W=/tmp/rrt-lk-$$; rm -rf "$W"; mkdir -p "$W/bin"
# 假 curl：LK_CURL_RC 给返回码；LK_UP_AFTER=N 表示前 N 次返回 7、之后「在听」(rc=52)
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo x >> "$COUNT_FILE"
n=$(wc -l < "$COUNT_FILE")
if [[ -n "${LK_UP_AFTER:-}" && "$n" -gt "$LK_UP_AFTER" ]]; then exit 52; fi
exit "${LK_CURL_RC:-7}"
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/sleep"
chmod +x "$W/bin/"*

run() { # run <label> <curl_rc> <up_after|""> <log content|"">
    local label="$1" rc="$2" up="$3" log="$4"
    : > "$W/count"
    if [[ -n "$log" ]]; then printf '%s\n' "$log" > "$W/server.log"; else : > "$W/server.log"; fi
    local out erc=0
    out="$( (
        set -euo pipefail
        export PATH="$W/bin:$PATH" COUNT_FILE="$W/count" LK_CURL_RC="$rc" LK_UP_AFTER="$up"
        PORT_LK_WS=7880; LOG_FILE="$W/server.log"; SERVER_DIR="$W/server"; STORAGE_DIR="$W/server/storage"
        info() { echo "[INFO] $*"; }; warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }; fail() { echo "[FAIL] $*"; }
        eval "$BLOCK"
        echo "SURVIVED-SET-E"
    ) 2>&1 )" || erc=$?
    printf '=== %-44s → rc=%s polls=%s ===\n' "$label" "$erc" "$(wc -l < "$W/count" | tr -d ' ')"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|INFO)\]' | cut -c1-150 | sed 's/^/    /' | head -4
    LAST_OUT="$out"; LAST_RC="$erc"; LAST_POLLS="$(wc -l < "$W/count" | tr -d ' ')"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
survived() { has 'SURVIVED-SET-E'; [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望 rc=0（段内不应 exit）实际 $LAST_RC"; }

echo "L1 端口在听 → OK"
run "L1" 52 "" ""
survived; has 'LiveKit 已监听'; lacks '[WARN]'; [[ "$LAST_POLLS" -eq 1 ]] && ok_ || bad "L1 应 1 次即过，实际 $LAST_POLLS"

echo "L2 端口不在听 → WARN，不中止"
run "L2" 7 "" ""
survived; has 'LiveKit 未在预期时间内监听'; has '不阻断部署'; [[ "$LAST_POLLS" -eq 35 ]] && ok_ || bad "L2 应轮询 35 次，实际 $LAST_POLLS"

echo "L3 binary not found"
run "L3" 7 "" '2026/12/05 10:00:00 WARN [livekit] binary not found, voice features may be unavailable'
survived; has '没找到 LiveKit 二进制'

echo "L4 failed to download"
run "L4" 7 "" 'WARN [livekit] failed to download LiveKit error="timeout"'
survived; has '联网下载失败'

echo "L5 max restart attempts"
run "L5" 7 "" 'ERROR [livekit] max restart attempts reached, giving up attempts=5'
survived; has '反复崩溃'

echo "L6 auto-start disabled"
run "L6" 7 "" 'INFO [livekit] auto-start disabled via RRT_LIVEKIT_AUTOSTART=false'
survived; has '按配置不自动启动'; has '可忽略本提示'

echo "L7 无可识别日志 → grep 指引"
run "L7" 7 "" 'some unrelated line'
survived; has "grep '\[livekit\]'"

echo "L8 延迟就绪（第 8 次轮询才在听）→ OK，不空等到 35"
run "L8" 7 8 ""
survived; has 'LiveKit 已监听'; [[ "$LAST_POLLS" -eq 9 ]] && ok_ || bad "L8 应 9 次，实际 $LAST_POLLS"

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ LiveKit 探测段 PASS"
exit "$FAIL"
