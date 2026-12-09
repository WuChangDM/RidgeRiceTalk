#!/usr/bin/env bash
# 回归探针：deploy-embedded.sh 收尾的「管理后台 / bootstrap token」提示段（审计 F-06/F-07）。
# 从真文件抽取整段（_RRT_TOKEN_FILE=… 到其后的 echo ""），桩 curl 按场景返回状态接口 JSON。
# 不变量（每条都对应一种新手真实会遇到的处境）：
#   T1 token 文件可读            → 打印 token + 「有效期 24 小时」+ 过期处置 + 泄漏处置
#   T2 已初始化                  → 说「直接登录，无需 token」，不再出现「首次运行 / 用 token」
#   T3 未初始化 + 有 token 无文件 → 说「重启会吊销旧的签发新的」（泄漏处置中途的状态）
#   T4 未初始化 + 无 token        → 说「重启会签发新 token」（过期后尚未重启）
#   T5 接口不通（服务未起）        → 中性文案，不谎称已初始化/未初始化
#   T6 标题不再写死「First run」    → 任何状态下标题都是「管理后台（Admin）」（T2 详查）
#   T7 无 curl                   → 同 T5（退回中性文案，不崩）
#   T8 set -e / -u / pipefail 下整段可独立运行（真脚本就是这三个选项）
#   T9 文件可读但内容为空（0 字节） → 不打印空 token；按状态接口判定
# 文件存在但当前用户读不了（0600 属 root）的分支：本机 Git Bash 无法真实模拟权限拒绝，
# 标 SKIP，V4 Linux 真机补测（见文末）。
# 用法：bash probe-token-banner.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0; SKIP=0
ok_()  { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

S="$(grep -n '^_RRT_TOKEN_FILE="\$STORAGE_DIR/.bootstrap_token"$' "$SRC" | head -1 | cut -d: -f1)"
[[ -n "$S" ]] || { echo "start anchor not found"; exit 2; }
E="$(awk -v s="$S" 'NR>s && /^echo ""$/{print NR; exit}' "$SRC")"
[[ -n "$E" && "$E" -gt "$S" ]] || { echo "end anchor not found"; exit 2; }
BLOCK="$(sed -n "${S},${E}p" "$SRC")"
printf '%s\n' "$BLOCK" | grep -q '_RRT_BS_STATE="initialized"'      || { echo "extract: missing state machine"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q '有效期 24 小时'                    || { echo "extract: missing expiry hint"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q 'rm -f \$_RRT_TOKEN_FILE'           || { echo "extract: missing leak procedure"; exit 2; }
# 抽取段不得依赖段内未定义的东西：真脚本在段前定义的颜色/地址变量由本探针提供
printf '%s\n' "$BLOCK" | grep -q 'ADMIN_BASE' && : || { echo "extract: unexpected block"; exit 2; }

W=/tmp/rrt-tokb-$$; rm -rf "$W"; mkdir -p "$W/bin" "$W/dep/storage"
TOKEN_TOK="rrt-bootstrap-0123456789abcdef"

# 桩 curl：只在 FAKE_BS_JSON 非空时返回它；为空则「连接失败」（rc=7，无输出）
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
[[ -n "$FAKE_BS_JSON" ]] || exit 7
printf '%s' "$FAKE_BS_JSON"
EOF
chmod +x "$W/bin/curl"

# run <label> <file-state:readable|empty|absent> <json|''> [nocurl]
run() {
    local label="$1" fstate="$2" json="$3" nocurl="${4:-}"
    local out rc=0
    rm -f "$W/dep/storage/.bootstrap_token"
    [[ "$fstate" == readable ]] && printf '%s' "$TOKEN_TOK" > "$W/dep/storage/.bootstrap_token"
    [[ "$fstate" == empty    ]] && : > "$W/dep/storage/.bootstrap_token"
    local path="$W/bin:$PATH"
    [[ -n "$nocurl" ]] && path="/usr/bin:/bin"   # 无桩 curl；真 curl 即便存在也拿不到假响应 → 视为「探测失败」
    out="$( {
        set -euo pipefail
        export PATH="$path" FAKE_BS_JSON="$json"
        STORAGE_DIR="$W/dep/storage"; PORT_API=8080; PORT_ADMIN=9090
        PUBLIC_ADDRESS="${PUBLIC_ADDRESS_ARG:-http://203.0.113.10:8080}"
        ADMIN_BASE="${PUBLIC_ADDRESS%:*}"
        case "$ADMIN_BASE" in http|https|ws|wss) ADMIN_BASE="" ;; esac
        C_GREEN=''; C_YELLOW=''; C_BLUE=''; C_RESET=''
        eval "$BLOCK"
        echo "STATE=$_RRT_BS_STATE TOKEN=[${BOOTSTRAP_TOKEN:-}]"
    } 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"; LAST_LABEL="$label"
    printf '=== %-52s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^STATE=' | sed 's/^/    /'
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "$LAST_LABEL: 应包含: $1"; }
# 每条用例都核对 Admin 访问地址（H-4：Admin 在独立端口，不是 API 端口）——除非该用例专门测无端口形态
visit_ok() { if [[ -z "${PUBLIC_ADDRESS_ARG+x}" || -n "$PUBLIC_ADDRESS_ARG" && "$PUBLIC_ADDRESS_ARG" != *:* ]]; then return 0; fi; has 'Visit http://203.0.113.10:9090/admin'; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "$LAST_LABEL: 不应包含: $1" || ok_; }
rc0()   { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "$LAST_LABEL: 期望 rc=0 实际 $LAST_RC"; }
state() { printf '%s' "$LAST_OUT" | grep -qF -- "STATE=$1 " && ok_ || bad "$LAST_LABEL: 期望 STATE=$1，实际 $(printf '%s' "$LAST_OUT" | grep -E '^STATE=')"; }

J_INIT='{"code":"OK","data":{"initialized":true,"needsBootstrap":false}}'
J_HTOK='{"code":"OK","data":{"initialized":false,"needsBootstrap":true}}'
J_NOTOK='{"code":"OK","data":{"initialized":false,"needsBootstrap":false}}'
# gin 的 c.JSON 走 encoding/json（冒号后无空格）；带空格的变体一并覆盖，防序列化实现变化
J_INIT_S='{"code":"OK", "data": {"initialized": true, "needsBootstrap": false}}'

echo "T1 token 文件可读 → 打印 token + 有效期 + 过期/泄漏处置"
run "T1" readable "$J_INIT"
rc0; visit_ok; state readable; has "Bootstrap Token: $TOKEN_TOK"; has '有效期 24 小时'; has '过期了？重启服务即自动签发新 token'
has '泄漏了？'; has "rm -f $W/dep/storage/.bootstrap_token"; has '创建 Owner 账户'

echo "T2 已初始化（无文件）→ 直接登录，无需 token；标题不写 First run"
run "T2" absent "$J_INIT"
rc0; visit_ok; state initialized; has '实例已初始化（Owner 已创建），直接用管理员账号登录即可'; has '无需 bootstrap token'
lacks 'First run'; lacks '首次运行'; lacks 'Bootstrap Token:'; lacks '创建 Owner'; lacks '有效期 24 小时'
has 'Visit http://203.0.113.10:9090/admin'
run "T2b (JSON with spaces)" absent "$J_INIT_S"
rc0; visit_ok; state initialized; has '实例已初始化'

echo "T3 未初始化 + 有 token 无文件 → 重启会吊销旧的签发新的"
run "T3" absent "$J_HTOK"
rc0; visit_ok; state has_token; has '实例尚未初始化，且磁盘上没有 token 文件'; has '重启服务会自动吊销旧 token 并签发新的'
lacks 'First run'; lacks 'Bootstrap Token:'; lacks '直接用管理员账号登录'

echo "T4 未初始化 + 无有效 token → 重启会签发新 token"
run "T4" absent "$J_NOTOK"
rc0; visit_ok; state no_token; has '实例尚未初始化，当前没有可用 token'; has '重启服务会自动签发新 token'
lacks 'Bootstrap Token:'; lacks '实例已初始化'

echo "T5 接口不通（服务未起，curl rc=7）→ 中性文案，不谎称状态"
run "T5" absent ""
rc0; visit_ok; state unknown; has 'Token 当前不可读或尚未生成'; has 'sudo cat'
lacks '实例已初始化'; lacks '实例尚未初始化'; lacks 'Bootstrap Token:'

echo "T5b 文件可读时即使接口不通 → 仍以文件为准（readable 优先）"
run "T5b" readable ""
rc0; visit_ok; state readable; has "Bootstrap Token: $TOKEN_TOK"

echo "T6 文件内容为空（0 字节）→ 不打印空 token"
run "T6" empty "$J_HTOK"
rc0; visit_ok; state has_token; lacks "Bootstrap Token: $TOKEN_TOK"; printf '%s' "$LAST_OUT" | grep -qE 'Bootstrap Token:[[:space:]]*$' && bad "T6: 打印了空 token" || ok_

echo "T7 无 curl → 中性文案，不崩"
run "T7" absent "" nocurl
rc0; visit_ok; state unknown; has 'Token 当前不可读或尚未生成'

echo "T8 ADMIN_BASE 为空（公网地址不带端口）→ 占位提示含 Admin 端口与 API 端口"
PUBLIC_ADDRESS_ARG="https://example.com" run "T8" readable "$J_INIT"
rc0; has 'http://<服务器IP>:9090/admin'; has '9090'; has '8080'; lacks 'Visit http://203.0.113.10'

echo "T9 token 值含 shell 特殊字符 → 原样打印，不被求值"
W_SPECIAL='a$b`c`d"e'
printf '%s' "$W_SPECIAL" > "$W/dep/storage/.bootstrap_token"
out="$( { set -euo pipefail; export PATH="$W/bin:$PATH" FAKE_BS_JSON="$J_INIT"; STORAGE_DIR="$W/dep/storage"; PORT_API=8080; PORT_ADMIN=9090; PUBLIC_ADDRESS="http://203.0.113.10:8080"; ADMIN_BASE="${PUBLIC_ADDRESS%:*}"; C_GREEN=''; C_YELLOW=''; C_BLUE=''; C_RESET=''; eval "$BLOCK"; } 2>&1 )" || rc0
if printf '%s' "$out" | grep -qF -- "Bootstrap Token: $W_SPECIAL"; then ok_; else bad "T9: 特殊字符 token 未原样输出"; fi
rm -f "$W/dep/storage/.bootstrap_token"

rm -rf "$W"
echo
SKIP=$((SKIP+1))
echo "RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP"
echo "⏭  SKIP: 文件存在但不可读（0600 属 root、非 root 重跑）→ 本机 Git Bash 无法模拟权限拒绝，待 Linux 真机（V4）"
[[ "$FAIL" -eq 0 ]] && echo "✅ token 提示段 PASS（$(printf '%s' "$BLOCK" | wc -l | tr -d ' ') 行，$((PASS+FAIL)) 断言）"
exit "$FAIL"
