#!/usr/bin/env bash
# 回归探针：lib/wscheck.sh 的 rrt_verify_ws_handshake —— 对外地址不可达时的本机回退（F-03）。
# 用假 curl（按目标 URL 返回预设的状态行/退出码）驱动真代码的每个分支。
# 关键不变量（N27 防线不能被回退削弱）：
#   U1 对外地址可直连 → 行为与修复前完全一致（不触发回退）
#   U2 对外不通 + 本机正常      → 降级通过（WARN），不 FAIL   ← F-03 的修复点
#   U3 对外不通 + 本机 403      → FAIL（CORS 白名单问题必须被检出，不能被降级掩盖）
#   U4 对外不通 + 本机 401+JWT  → FAIL（token 被拒不能被降级掩盖）
#   U5 对外不通 + 本机 503 未初始化 → 降级通过
#   U6 对外不通 + 本机也不通     → FAIL（服务真没在听）
#   U7 对外直连 403 / 401+JWT / 503未初始化 / 401无JWT / 101 → 原规则不变
#   U8 对抗式复审 SH-2：回退探测的 URL 必须与主探测同一构造（带 ?token=）
#
# SH-2 教训（本探针曾经的盲区）：此前假 curl 对「本机请求」无条件返回预设状态行，与 URL
# 是否带 token 无关。于是 U4「本机 401 + JWT → FAIL」在**修复前的缺陷代码**上也是 PASS ——
# 它只证明了「给了 401 会判 FAIL」，没证明「我们发出的 URL 是对的」。真实缺陷（回退 URL 漏 token）
# 在全绿下存在。现在假 curl 忠实于真实服务端：AUTH=jwt 模式下，本机请求**带 token 才 101**，
# 不带 token 一律 401 —— 修复前的代码会让 U8 失败。
# 用法：bash probe-wscheck.sh <path-to-server/scripts/lib/wscheck.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB="${1:-$_TROOT/lib/wscheck.sh}"
[[ -f "$LIB" ]] || { echo "not found: $LIB"; exit 2; }
PASS=0; FAIL=0
W=/tmp/rrt-wschk-$$; mkdir -p "$W/bin"
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# 从真 curl 的参数里抓 Origin 头，验证回退探测仍发对外 origin；并记录本机探测收到的完整 URL。
# AUTH=jwt（SH-2 忠实模式）：本机请求 URL 带 token=<JWT> 才返回 101，否则 401 —— 与真实服务端一致。
cat > "$W/bin/curl" <<'CURL'
#!/usr/bin/env bash
url="${!#}"; spec="$FAKE_PUBLIC"; is_local=0
[[ "$url" == *127.0.0.1* ]] && { spec="$FAKE_LOCAL"; is_local=1; }
origin=""; prev=""
for a in "$@"; do [[ "$prev" == "-H" && "$a" == Origin:* ]] && origin="${a#Origin: }"; prev="$a"; done
if [[ "$is_local" == 1 && "${AUTH:-}" == jwt ]]; then
    if [[ "$url" == *"token=${JWT_EXPECT}"* ]]; then spec="28:HTTP/1.1 101 Switching Protocols"
    else spec="0:HTTP/1.1 401 Unauthorized"; fi
fi
rc="${spec%%:*}"; line="${spec#*:}"
[[ -n "$line" ]] && { printf '%s\r\nX: y\r\n\r\n' "$line"; [[ "$line" == *503* && "${BODY_NOTINIT:-0}" == 1 ]] && printf '{"code":"SERVER_NOT_INITIALIZED"}\n'; }
# 真代码对 curl 用了 2>/dev/null（stderr 被丢弃），故 Origin/URL 记录写文件而非 stderr
[[ "$is_local" == 1 ]] && printf 'LOCAL_ORIGIN=%s\nLOCAL_URL=%s\n' "$origin" "$url" >> "$ORIGIN_LOG"
exit "$rc"
CURL
chmod +x "$W/bin/curl"

# run <label> <public spec> <local spec> [jwt] [body_notinit] [auth_mode] → 期望由调用方断言
run() {
    local label="$1" pub="$2" loc="$3" jwt="${4:-}" ni="${5:-0}" auth="${6:-}"
    local out rc=0
    : > "$W/origin.log"
    out="$( (
        export PATH="$W/bin:$PATH" FAKE_PUBLIC="$pub" FAKE_LOCAL="$loc" BODY_NOTINIT="$ni" ORIGIN_LOG="$W/origin.log"
        export AUTH="$auth" JWT_EXPECT="$jwt"
        warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }; fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }
        # shellcheck source=/dev/null
        . "$LIB"
        rrt_verify_ws_handshake "http" "203.0.113.10" "8080" "$jwt"
    ) 2>&1 )" || rc=$?
    out="${out}
$(cat "$W/origin.log")"
    printf '=== %-46s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|FAIL)\]|^LOCAL_' | sed 's/^/    /' | head -5
    LAST_OUT="$out"; LAST_RC="$rc"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
pass_() { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望通过(0) 实际 $LAST_RC"; }
fail_() { [[ "$LAST_RC" -eq 1 ]] && ok_ || bad "期望失败(1) 实际 $LAST_RC"; }

echo "U1 对外可直连 → 不触发回退（行为与修复前一致）"
run "U1a 直连 101"            "0:HTTP/1.1 101 Switching Protocols" "7:"
pass_; has '101 Switching Protocols'; lacks 'LOCAL_ORIGIN'; lacks '降级通过'
run "U1b 直连 401 无 JWT"     "0:HTTP/1.1 401 Unauthorized" "7:"
pass_; has '受限）通过'; lacks 'LOCAL_ORIGIN'
run "U1c 直连 403（N27）"     "0:HTTP/1.1 403 Forbidden" "7:"
fail_; has 'N27 故障签名'; lacks 'LOCAL_ORIGIN'
run "U1d 直连 503 未初始化"   "0:HTTP/1.1 503 Service Unavailable" "7:" "" 1
pass_; has 'SERVER_NOT_INITIALIZED'; lacks 'LOCAL_ORIGIN'

echo "U2 对外不通 + 本机正常 → 降级通过"
run "U2a 拒绝(7) + 本机 401 无JWT" "7:" "0:HTTP/1.1 401 Unauthorized"
pass_; has '降级通过'; has 'LOCAL_ORIGIN=http://203.0.113.10:8080'; has '安全组'
run "U2b 超时(28) + 本机 401"      "28:" "0:HTTP/1.1 401 Unauthorized"
pass_; has '降级通过'; has 'LOCAL_ORIGIN=http://203.0.113.10:8080'
run "U2c 无状态行(000) + 本机 101" "0:" "0:HTTP/1.1 101 Switching Protocols"
pass_; has '降级通过'; has 'LOCAL_ORIGIN=http://203.0.113.10:8080'
lacks '[FAIL]'

echo "U3 对外不通 + 本机 403 → 必须 FAIL（回退不得掩盖 CORS 问题）"
run "U3 拒绝 + 本机 403" "7:" "0:HTTP/1.1 403 Forbidden"
fail_; has 'N27 故障签名'; lacks '降级通过'

echo "U4 对外不通 + 本机 401 + 带 JWT → 必须 FAIL（本机确实拒了这个 token）"
run "U4 拒绝 + 本机 401 + JWT" "7:" "0:HTTP/1.1 401 Unauthorized" "eyJ.fake.token"
fail_; has 'token 被拒'; lacks '降级通过'

echo "U5 对外不通 + 本机 503 未初始化 → 降级通过"
run "U5 拒绝 + 本机 503 NOT_INIT" "7:" "0:HTTP/1.1 503 Service Unavailable" "" 1
pass_; has '降级通过'; lacks '[FAIL]'

echo "U6 对外不通 + 本机也不通 → FAIL"
run "U6a 拒绝 + 本机拒绝" "7:" "7:"
fail_; has '复探也未通过'; has 'ss -tlnp'; lacks '降级通过'
run "U6b 超时 + 本机超时" "28:" "28:"
fail_; has '复探也未通过'

echo "U7 回退下的非预期状态码 → FAIL（不放宽）"
run "U7 拒绝 + 本机 500" "7:" "0:HTTP/1.1 500 Internal Server Error"
fail_; has '非预期状态码 500'; lacks '降级通过'

echo "U8 SH-2：回退探测的 URL 必须带 token，且与主探测同一构造（假 curl 忠实模式）"
# 8a 服务端认这个 token：回退请求带了 token → 101 → 降级通过。修复前（不带 token）此处 401 → FAIL「token 被拒」。
run "U8a 本机认 token（URL 带 token 才 101）" "7:" "ignored" "eyJ.fake.token" 0 jwt
pass_; has '降级通过'; has '101 Switching Protocols'
has "LOCAL_URL=http://127.0.0.1:8080/ws?token=eyJ.fake.token"
lacks 'token 被拒'; lacks '[FAIL]'
# 8b 同一忠实模式下，主探测与回退探测的 token 一致：主探测 URL 也必须带同一个 token（防只修一处）。
#     用「对外也不可达」无法观测主探测 URL，故改为：对外可达且认 token → 101，且记录到的对外请求带 token。
#     假 curl 只记录本机 URL，这里改用行为断言：带 token 直连 101 → 通过且不触发回退。
run "U8b 直连带 token → 101，不回退" "0:HTTP/1.1 101 Switching Protocols" "7:" "eyJ.fake.token" 0 jwt
pass_; has '101 Switching Protocols'; lacks 'LOCAL_ORIGIN'; lacks '降级通过'
# 8c 忠实模式 + 服务端不认任何 token（JWT_EXPECT 设成别的值）→ 回退 401 → 仍是 FAIL「token 被拒」（U4 的语义不被削弱）。
run "U8c 本机拒 token → 仍 FAIL" "7:" "ignored" "eyJ.fake.token" 0 jwt
LAST_OUT="${LAST_OUT//token=eyJ.fake.token/token=<other>}"   # 仅用于展示，断言看下方
# 直接重跑一次真实场景：期望 token 与请求里的不同
out_rc=0
: > "$W/origin.log"
o="$( (
    export PATH="$W/bin:$PATH" FAKE_PUBLIC="7:" FAKE_LOCAL="ignored" BODY_NOTINIT=0 ORIGIN_LOG="$W/origin.log" AUTH=jwt JWT_EXPECT="a-different-token"
    warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }; fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }
    . "$LIB"
    rrt_verify_ws_handshake "http" "203.0.113.10" "8080" "eyJ.fake.token"
) 2>&1 )" || out_rc=$?
LAST_OUT="$o"; LAST_RC=$out_rc
printf '=== %-46s → rc=%s ===\n' "U8c 重跑：服务端不认该 token" "$LAST_RC"
printf '%s\n' "$LAST_OUT" | grep -E '^\[(OK|WARN|FAIL)\]' | sed 's/^/    /' | head -3
fail_; has 'token 被拒'; lacks '降级通过'
# 8d RRT_WS_PROBE_TOKEN 环境变量路径（用户按脚本提示的重跑方式）同样必须带 token
# （out_rc 必须在这里重置：上一版沿用了 U8c 的失败码 —— 子 shell 成功时 `|| out_rc=$?` 不触发 ——
#  表现为 U8d「假失败」，是探针 bug 而非被测代码缺陷。）
out_rc=0
: > "$W/origin.log"
o="$( (
    export PATH="$W/bin:$PATH" FAKE_PUBLIC="7:" FAKE_LOCAL="ignored" BODY_NOTINIT=0 ORIGIN_LOG="$W/origin.log" AUTH=jwt JWT_EXPECT="envtok123"
    export RRT_WS_PROBE_TOKEN="envtok123"
    warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }; fail() { echo "[FAIL] $*"; }; info() { echo "[INFO] $*"; }
    . "$LIB"
    rrt_verify_ws_handshake "http" "203.0.113.10" "8080" ""
) 2>&1 )" || out_rc=$?
LAST_OUT="$o
$(cat "$W/origin.log")"; LAST_RC=$out_rc
printf '=== %-46s → rc=%s ===\n' "U8d RRT_WS_PROBE_TOKEN 环境变量" "$LAST_RC"
printf '%s\n' "$LAST_OUT" | grep -E '^\[(OK|WARN|FAIL)\]|^LOCAL_URL' | sed 's/^/    /' | head -3
pass_; has '降级通过'; has 'LOCAL_URL=http://127.0.0.1:8080/ws?token=envtok123'

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ wscheck 本机回退 PASS（N27 防线未削弱；SH-2 回退 URL 带 token）"
exit "$FAIL"
