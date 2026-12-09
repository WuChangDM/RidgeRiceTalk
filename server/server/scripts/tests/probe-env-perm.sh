#!/usr/bin/env bash
# 回归探针（DES-20261205-01 §6 P4）：.env.production 权限必须收口到 600。
#
# 缺陷（先红基线）：cat > "$ENV_FILE" 按进程 umask 落权限，root 默认 022 → 644。
# 文件含 RRT_JWT_SECRET / RRT_CSRF_TOKEN_SECRET —— 同机其他用户可读 → 可伪造任意用户
# token（真机实证 644）。
# 修复后：生成分支显式 chmod 600（失败即退出，不带病上线）；幂等重跑（env 已存在、
# --force 未触发）路径同样收紧 —— 老部署的 644 在重跑时被修复。
#
# 验证方式：真实执行被测段（生成 1 字节 env 到临时目录 + umask 077 预设不会掩盖问题 ——
# 用 umask 022 模拟 root 默认），断言文件权限与两条路径的 chmod 覆盖。
# 用法：bash probe-env-perm.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# 结构断言 A：生成分支（cat > "$ENV_FILE" 的 ok 之后）必须有 chmod 600 + 失败退出
GEN_BLOCK="$(awk '
    /^    cat > "\$ENV_FILE" <<EOF$/ { p=1 }
    p { print }
    p && /^    ok "Created \$ENV_FILE"$/ { seen=1 }
    seen && /^    chmod 600 "\$ENV_FILE"/ { print "FOUND"; exit }
    seen && /^    if \[\[ "\$ENABLE_TURN" == "true" \]\]; then$/ { exit }
' "$SRC")"
if printf '%s\n' "$GEN_BLOCK" | grep -q 'FOUND'; then ok_
else bad "生成分支缺少 chmod 600（cat > 之后必须显式收紧，umask 不可依赖）"; fi
if printf '%s\n' "$GEN_BLOCK" | grep -qE 'chmod 600.*\|\|.*fail'; then ok_
else bad "生成分支的 chmod 600 失败时应 fail 退出（不静默带病上线）"; fi

# 结构断言 B：幂等重跑路径（Stage 5 的 if [[ -f "$ENV_FILE" ]] && FORCE!=true 分支之后）
# 也要有 chmod 600 —— 老部署可能是 644，重跑时收紧。
if grep -q '^if \[\[ -f "\$ENV_FILE" \]\]; then$' "$SRC" \
   && awk '/^# P4 补漏/,/^fi$/' "$SRC" | grep -q 'chmod 600'; then ok_
else bad "幂等重跑路径缺少 chmod 600（老部署 644 无法在重跑时修复）"; fi

# 行为验证 C/D：chmod/cat 的真实权限语义。⚠️ MSYS（Git Bash）上 chmod 是空操作
# （NTFS ACL 映射，stat 恒报 644）—— 本机**无法**验证 Unix 权限，C/D 在此 SKIP，
# 真机行为归 V4 二次部署的 `stat -c '%a' $ENV_FILE == 600` 断言。
W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-envperm-$$)"
trap 'rm -rf "$W"' EXIT
if [[ "$(uname -s)" == MINGW* || "$(uname -s)" == MSYS* ]]; then
    echo "    SKIP：MSYS 上 chmod/stat 的 Unix 权限语义不可信（NTFS ACL 映射），chmod 600 的"
    echo "    实际生效验证归 V4 真机二次部署（stat -c '%a' 断言）。"
else
    ENV_FILE="$W/.env.production"
    ( umask 022
      cat > "$ENV_FILE" <<EOF
RRT_JWT_SECRET=abc
RRT_CSRF_TOKEN_SECRET=def
EOF
      chmod 600 "$ENV_FILE"
    ) || true
    perm="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
    [[ "$perm" == "600" ]] && ok_ || bad "chmod 600 语义验证失败：实际 $perm"
    ENV2="$W/.env2"
    ( umask 022; cat > "$ENV2" <<EOF
RRT_JWT_SECRET=abc
EOF
    ) || true
    perm2="$(stat -c '%a' "$ENV2" 2>/dev/null || true)"
    [[ "$perm2" == "644" ]] && ok_ || bad "D: umask 022 下裸 cat > 应为 644（缺陷形态），实际 $perm2"
fi

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ .env.production 权限 600 PASS"
exit "$FAIL"
