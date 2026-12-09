#!/usr/bin/env bash
# 回归探针：deploy-embedded.sh 的 --public-address 自动探测段（审计 F-04）。
# 从真文件抽取整段（if [[ -z "$PUBLIC_ADDRESS" ]] … fi），桩掉 rrt_public_ip / hostname / read，
# 载入真 lib/net.sh 做 rrt_is_private_host 判定。
# 不变量：
#   P1 公网探测成功返回公网 IP        → 采用，无私网 WARN
#   P2 探测失败回退 hostname -I 首地址 = 私网（10.x）→ 非交互模式也打出醒目 WARN + 建议 --public-address，
#                                        并置 _DETECTED_PRIVATE_NOTICE（供收尾再次提示）
#   P3 回退地址 = docker0 网段 172.17.x → 同 P2（审计点名的场景）
#   P4 回退地址 = 回环 127.0.0.1       → 同 P2
#   P5 回退地址是真实公网 IP            → 采用，无 WARN（回退本身不是问题，私网才是）
#   P6 两个来源都没有                   → fail + exit 1，示例文案不再有 'http://8080' 这种缺 IP 的错误示例
#   P7 用户显式传 --public-address     → 整段跳过，_DETECTED_PRIVATE_NOTICE 为空
#   P8 交互模式（stdin 是 tty，答 n）    → 取消并 exit 1（既有行为不回归）
# 用法：bash probe-public-addr.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
LIBDIR="$(cd "$(dirname "$SRC")/lib" && pwd)"
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

S="$(grep -n '^if \[\[ -z "\$PUBLIC_ADDRESS" \]\]; then$' "$SRC" | head -1 | cut -d: -f1)"
E="$(awk -v s="$S" 'NR>s && /^    _DETECTED_PRIVATE_NOTICE=""$/{f=1; next} f && /^fi$/{print NR; exit}' "$SRC")"
[[ -n "$S" && -n "$E" && "$E" -gt "$S" ]] || { echo "anchors not found S=$S E=$E"; exit 2; }
BLOCK="$(sed -n "${S},${E}p" "$SRC")"
printf '%s\n' "$BLOCK" | grep -q '是内网/回环地址'    || { echo "extract: missing private warning"; exit 2; }
printf '%s\n' "$BLOCK" | tail -1 | grep -q '^fi$'    || { echo "extract: does not end at fi"; exit 2; }

W=/tmp/rrt-pub-$$; rm -rf "$W"; mkdir -p "$W/bin"
# 桩 hostname：回退地址由 FAKE_LOCAL_IP 给出（模拟 `hostname -I | awk '{print $1}'`）
# FAKE_LOCAL_IP 为空 → hostname -I 也输出空（模拟「一个地址都没有」的机器，P6 用）
cat > "$W/bin/hostname" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == "-I" ]] || exit 1
[[ -z "$FAKE_LOCAL_IP" ]] && exit 0
printf '%s %s\n' "$FAKE_LOCAL_IP" "192.168.99.99"
EOF
chmod +x "$W/bin/hostname"

run() { # run <label> <public_ip|""> <local_ip|""> <mode:noninteractive|tty-n|tty-enter> [explicit addr]
    local label="$1" pubip="$2" localip="$3" mode="$4" explicit="${5:-}"
    local out rc=0 stdin=/dev/null input=""
    [[ "$mode" == tty-n ]] && { input="n"; }
    [[ "$mode" == tty-enter ]] && { input=""; }
    out="$( {
        # 交互模拟：[[ -t 0 ]] 需要真 tty。Git Bash 下无法凭空造 tty，改用「定义 -t 探测等价物」不可行
        # （[[ -t 0 ]] 是语法层）。故 tty 用例仅在该分支可达时执行：用 script(1) 不一定存在。
        # 这里直接走非交互（stdin=/dev/null），tty 相关用例见下方 tty_run。
        set -euo pipefail
        export PATH="$W/bin:$PATH" FAKE_LOCAL_IP="$localip"
        # shellcheck source=/dev/null
        . "$LIBDIR/net.sh"
        rrt_public_ip() { [[ -n "$pubip" ]] && { printf '%s\n' "$pubip"; return 0; }; return 1; }
        PORT_API=8080; PUBLIC_ADDRESS="$explicit"; PUBLIC_ADDRESS_EXPLICIT=false
        info() { echo "[INFO] $*"; }; warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }; fail() { echo "[FAIL] $*"; }
        eval "$BLOCK"
        echo "RESULT PUBLIC_ADDRESS=$PUBLIC_ADDRESS NOTICE=[${_DETECTED_PRIVATE_NOTICE:-}]"
    } </dev/null 2>&1 )" || rc=$?
    printf '=== %-46s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|FAIL|INFO)\]|^RESULT' | cut -c1-120 | sed 's/^/    /' | head -6
    LAST_OUT="$out"; LAST_RC="$rc"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
rc0()   { [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望 rc=0 实际 $LAST_RC"; }
rc1()   { [[ "$LAST_RC" -eq 1 ]] && ok_ || bad "期望 rc=1 实际 $LAST_RC"; }

echo "P1 公网探测成功 → 采用，无私网 WARN"
run "P1" "203.0.113.10" "" noninteractive
rc0; has 'PUBLIC_ADDRESS=http://203.0.113.10:8080'; has 'NOTICE=[]'; lacks '内网/回环地址'

echo "P2 回退到私网 10.x（阿里云 VPC 内网网卡场景）→ 醒目 WARN + NOTICE"
run "P2" "" "10.0.0.12" noninteractive
rc0; has 'PUBLIC_ADDRESS=http://10.0.0.12:8080'; has '是内网/回环地址'; has '--public-address http://<公网IP或域名>:8080'
has 'NOTICE=[10.0.0.12]'; has '公网探测失败后回退本机网卡'; has '非交互模式：已采用探测地址'

echo "P3 回退到 docker0 172.17.x → 同 P2"
run "P3" "" "172.17.0.1" noninteractive
rc0; has '是内网/回环地址'; has 'NOTICE=[172.17.0.1]'

echo "P4 回退到回环 127.0.0.1 → 同 P2"
run "P4" "" "127.0.0.1" noninteractive
rc0; has '是内网/回环地址'; has 'NOTICE=[127.0.0.1]'

echo "P5 回退地址本身是公网 IP → 采用，无 WARN"
run "P5" "" "198.51.100.7" noninteractive
rc0; has 'PUBLIC_ADDRESS=http://198.51.100.7:8080'; lacks '内网/回环地址'; has 'NOTICE=[]'

echo "P6 两个来源都没有 → exit 1，示例文案完整"
run "P6" "" "" noninteractive
rc1; has '--public-address 是必填参数'; has 'http://<服务器公网IP>:8080'; lacks 'http://8080 '

echo "P7 显式 --public-address → 整段跳过"
run "P7" "" "10.0.0.12" noninteractive "http://example.com:8080"
rc0; has 'PUBLIC_ADDRESS=http://example.com:8080'; has 'NOTICE=[]'; lacks '内网/回环地址'

echo "P8 探测服务返回私网地址（异常但可能）→ 同样 WARN"
run "P8" "192.168.1.5" "" noninteractive
rc0; has '是内网/回环地址'; has 'NOTICE=[192.168.1.5]'; has '探测服务返回了内网地址'

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ 公网地址探测段 PASS（非交互路径）"
echo "ℹ️ 交互 tty 分支（[Y/n] 询问）本机 Git Bash 无法造 tty，未覆盖——既有逻辑未改动，V4 真机交互复跑覆盖。"
exit "$FAIL"
