#!/usr/bin/env bash
# 回归探针：deploy-embedded.sh「非 root 经 sudo 包装包管理器」四条路径都必须
# 恰好执行一次真实二进制（不递归、不把 VAR= 前缀误当命令名）。
# 来源：DES-20261205-01 S4，2026-12-05 实测抓到 `sudo VAR=x apt-get` → rc=127。
# 用假包管理器 + 假 sudo 验证「命令解析路径」，不触碰真实系统。
set -u
B=/tmp/rrt-probe-bin
S=/tmp/rrt-probe-sudo
rm -rf "$B" "$S" && mkdir -p "$B" "$S"
cat > "$B/fakepkg" <<'FAKE'
#!/usr/bin/env bash
echo "REAL-EXEC: $(basename "$0") $*"
FAKE
chmod +x "$B/fakepkg"
cat > "$S/sudo" <<'SUDO'
#!/usr/bin/env bash
if [[ "${1:-}" == "-n" && "${2:-}" == "true" ]]; then exit 0; fi
exec "$@"
SUDO
chmod +x "$S/sudo"
for n in apt-get dnf yum apk; do ln -sf "$B/fakepkg" "$B/$n"; done
export PATH="$S:$B:$PATH"

# 被测对象：与 deploy-embedded.sh rrt_install_sysdeps 内的包装函数逐字一致
OUT="$(
    apt-get()  { sudo env DEBIAN_FRONTEND=noninteractive apt-get "$@"; }
    dnf()      { sudo dnf "$@"; }
    yum()      { sudo yum "$@"; }
    apk()      { sudo apk "$@"; }
    apt-get install -y -qq pkgA; echo "apt-get rc=$?"
    dnf install -y pkgB;         echo "dnf rc=$?"
    yum install -y pkgC;         echo "yum rc=$?"
    apk add --no-cache pkgD;     echo "apk rc=$?"
)"
rm -rf "$B" "$S"
printf '%s\n' "$OUT"
N="$(printf '%s\n' "$OUT" | grep -c '^REAL-EXEC: ' || true)"
FAIL=0
[[ "$N" == "4" ]] || { echo "❌ 期望 4 次 REAL-EXEC，实际 $N"; FAIL=1; }
printf '%s\n' "$OUT" | grep -q '^REAL-EXEC: apt-get install -y -qq pkgA$' || { echo "❌ apt-get 路径未执行真实二进制"; FAIL=1; }
printf '%s\n' "$OUT" | grep -q 'not found' && { echo "❌ 出现 not found（VAR= 前缀被误当命令名）"; FAIL=1; }
printf '%s\n' "$OUT" | grep -q 'rc=0$' && [[ "$(printf '%s\n' "$OUT" | grep -c 'rc=0$')" == "4" ]] || { echo "❌ 有包装函数返回非 0"; FAIL=1; }
[[ "$FAIL" == "0" ]] && echo "✅ sudo 包装四路径 PASS（各执行一次，无递归，apt-get 前缀经 env 传递）"
exit "$FAIL"
