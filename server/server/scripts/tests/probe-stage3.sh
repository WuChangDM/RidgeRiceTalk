#!/usr/bin/env bash
# 回归探针：deploy-embedded.sh Stage 3 的前端产物三级降级链（S2，审计 F-02 blocker）。
# 做法：从真文件按锚点**抽取** Stage 3 整段（含 copy_prebuilt_frontend 定义），
# 在桩环境里 source 执行——测的就是真代码，不是手抄副本。
# 覆盖：
#   T1 npm 缺失 + 有预构建产物      → voice/admin 均用预构建产物，继续（核心修复点）
#   T2 npm 存在 + 源码可构建         → 走源码构建，不用预构建
#   T3 npm 存在 + 源码构建失败       → 回退预构建产物（不中止）
#   T4 npm 缺失 + 无 admin 预构建    → exit 1（fail-fast，不再假成功）
#   T5 npm 缺失 + 无 voice 预构建    → 仅 warn，继续（voice 非致命）
#   T6 --skip-frontend + 无源码产物  → 用预构建产物兜底（回归：函数须在 else 分支可用）
#   T7 产物落位路径                   → $SERVER_DIR/webhost/dist/<name>/index.html（服务端真正读的路径）
# 用法：bash probe-stage3.sh <path-to-deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_()   { PASS=$((PASS+1)); }
bad()   { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# —— 抽取 Stage 3：从 "copy_prebuilt_frontend() {" 所在注释块起，到 stage-3 的收尾 fi ——
S="$(grep -n '^# 将仓库自带的预构建产物放到服务端真正读取的路径。' "$SRC" | head -1 | cut -d: -f1)"
E="$(awk -v s="$S" 'NR>s && /^# Stage 4\/7: 构建后端/ {print NR-3; exit}' "$SRC")"
[[ -n "$S" && -n "$E" ]] || { echo "anchors not found S=$S E=$E"; exit 2; }
STAGE3="$(sed -n "${S},${E}p" "$SRC")"
# 抽取件自检：必须包含两个函数定义与 admin 调用，且整段在顶层 fi 处结束
printf '%s' "$STAGE3" | grep -q '^copy_prebuilt_frontend() {' || { echo "extract: missing copy_prebuilt_frontend"; exit 2; }
printf '%s' "$STAGE3" | grep -q '^    place_frontend() {'   || { echo "extract: missing place_frontend"; exit 2; }
printf '%s' "$STAGE3" | grep -q '^    place_frontend "admin" true' || { echo "extract: missing admin call"; exit 2; }
printf '%s' "$STAGE3" | tail -3 | grep -q '^fi$'            || { echo "extract: block does not end at top-level fi"; exit 2; }

# —— 桩环境 ——
run_case() { # run_case <label> <npm:yes|no> <skip_frontend:true|false> <prebuilt voice:0|1> <prebuilt admin:0|1> <src build:ok|fail|->
    local label="$1" npm="$2" skip="$3" pb_voice="$4" pb_admin="$5" build="$6"
    local R=/tmp/rrt-s3-$$; rm -rf "$R"; mkdir -p "$R/bin" "$R/proj/webhost" "$R/dep/web"
    local out rc=0
    # 预构建产物桩
    [[ "$pb_voice" == 1 ]] && { mkdir -p "$R/proj/webhost/dist/voice/assets"; echo '<html>voice-prebuilt</html>' > "$R/proj/webhost/dist/voice/index.html"; echo 'js' > "$R/proj/webhost/dist/voice/assets/a.js"; }
    [[ "$pb_admin" == 1 ]] && { mkdir -p "$R/proj/webhost/dist/admin/assets"; echo '<html>admin-prebuilt</html>' > "$R/proj/webhost/dist/admin/index.html"; echo 'js' > "$R/proj/webhost/dist/admin/assets/a.js"; }
    # 假 npm：在 cwd 下制造 dist/（模拟 vite build 产物），或按 build=fail 失败
    if [[ "$npm" == yes ]]; then
        cat > "$R/bin/npm" <<NP
#!/usr/bin/env bash
case "\$1" in
  ci) [[ "$build" == fail ]] && { echo "npm ERR: simulated ci failure"; exit 1; }; exit 0 ;;
  run) mkdir -p dist/assets; echo "<html>\$(basename "\$PWD")-built</html>" > dist/index.html; echo 'built' > dist/assets/a.js; echo "built ok" ;;
esac
NP
        chmod +x "$R/bin/npm"
        # 源码目录存在 → 才会尝试源码构建
        mkdir -p "$R/dep/web/admin" "$R/dep/web/voice"
    fi
    # 在子 shell 里跑抽出来的真代码；fail 用会 exit 1 的桩
    out="$( (
        set -euo pipefail
        export PATH="$R/bin:$PATH"
        PROJECT_DIR="$R/proj"; SERVER_DIR="$R/dep/server"; WEB_DIR="$R/dep/web"; TOTAL_STAGES=7
        SKIP_FRONTEND="$skip"
        stage() { echo "[STAGE] $*"; }; info() { echo "[INFO] $*"; }; warn() { echo "[WARN] $*"; }; ok() { echo "[OK] $*"; }
        fail() { echo "[FAIL] $*"; return 0; }   # 真脚本的 fail 只打印；exit 由被测代码自己决定
        eval "$STAGE3"
        echo "STAGE3-COMPLETED"
    ) 2>&1 )" || rc=$?
    printf '=== %s → exit=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | sed 's/^/    /' | grep -vE '^\s+\[(STAGE|INFO) (常见原因|Skipping)' | head -14
    LAST_OUT="$out"; LAST_RC="$rc"; LAST_R="$R"
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "输出应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "输出不应包含: $1" || ok_; }
exit_is() { [[ "$LAST_RC" -eq "$1" ]] && ok_ || bad "期望 exit=$1 实际 $LAST_RC"; }
file_is() { [[ -f "$1" ]] && ok_ || bad "文件应存在: $1"; }
file_not() { [[ -e "$1" ]] && bad "文件不应存在: $1" || ok_; }
content() { [[ -f "$1" && "$(cat "$1")" == "$2" ]] && ok_ || bad "$1 内容应为 [$2] 实际 [$(cat "$1" 2>/dev/null)]"; }

echo "T1 npm 缺失 + 有预构建产物（核心修复：此前静默跳过 → /admin 404）"
run_case T1 no false 1 1 -
exit_is 0; has 'STAGE3-COMPLETED'
has 'voice frontend: 使用仓库预构建产物'; has 'admin frontend: 使用仓库预构建产物'
lacks '[FAIL]'
file_is "$LAST_R/dep/server/webhost/dist/admin/index.html"; content "$LAST_R/dep/server/webhost/dist/admin/index.html" '<html>admin-prebuilt</html>'
file_is "$LAST_R/dep/server/webhost/dist/admin/assets/a.js"
file_is "$LAST_R/dep/server/webhost/dist/voice/index.html"
rm -rf "$LAST_R"

echo "T2 npm 存在 + 源码可构建 → 走源码构建"
run_case T2 yes false 1 1 ok
exit_is 0; has 'STAGE3-COMPLETED'
has 'admin frontend built and copied'; has 'voice frontend built and copied'
lacks '使用仓库预构建产物'
content "$LAST_R/dep/server/webhost/dist/admin/index.html" '<html>admin-built</html>'
rm -rf "$LAST_R"

echo "T3 npm 存在 + 源码构建失败 → 回退预构建产物（不中止）"
run_case T3 yes false 1 1 fail
exit_is 0; has 'STAGE3-COMPLETED'
has '前端源码构建失败'; has 'admin frontend: 使用仓库预构建产物'
content "$LAST_R/dep/server/webhost/dist/admin/index.html" '<html>admin-prebuilt</html>'
rm -rf "$LAST_R"

echo "T4 npm 缺失 + 无 admin 预构建 → exit 1（fail-fast）"
run_case T4 no false 1 0 -
exit_is 1; lacks 'STAGE3-COMPLETED'
has '[FAIL] admin 前端产物不可用'; has '/admin 将 404'
rm -rf "$LAST_R"

echo "T5 npm 缺失 + 无 voice 预构建 → 仅 warn，继续"
run_case T5 no false 0 1 -
exit_is 0; has 'STAGE3-COMPLETED'
has '[WARN] voice 前端产物不可用'
file_is "$LAST_R/dep/server/webhost/dist/admin/index.html"
rm -rf "$LAST_R"

echo "T6 --skip-frontend + 无源码 dist → 预构建兜底（函数须在 else 分支可用）"
run_case T6 no true 1 1 -
exit_is 0; has 'STAGE3-COMPLETED'
lacks 'command not found'
file_is "$LAST_R/dep/server/webhost/dist/admin/index.html"; content "$LAST_R/dep/server/webhost/dist/admin/index.html" '<html>admin-prebuilt</html>'
file_is "$LAST_R/dep/server/webhost/dist/voice/index.html"
rm -rf "$LAST_R"

echo "T7 产物落位路径 = 服务端读取路径"
run_case T7 no false 1 1 -
[[ -f "$LAST_R/dep/server/webhost/dist/admin/index.html" ]] && ok_ || bad "T7 路径"
rm -rf "$LAST_R"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ Stage 3 三级降级链 PASS"
exit "$FAIL"
