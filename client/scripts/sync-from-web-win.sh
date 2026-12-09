#!/usr/bin/env bash
# sync-from-web-win.sh
# 将 web-win（UI 设计原型·上游）的组件单向同步到 ridgericetalk-win（下游·接入真实 store/api）。
#
# 同步范围：
#   - web-win/src/components/*.tsx  -> ridgericetalk-win/src/renderer/components/
#   - web-win/src/styles.css       -> ridgericetalk-win/src/renderer/styles.css （仅当存在且不同时）
#
# 不同步（这些文件包含 Mock 数据 / 入口，不属于设计源）：
#   - web-win/src/types.ts、web-win/src/App.tsx、web-win/src/main.tsx、Mock 数据常量
#
# 重要提示：
#   web-win 组件为 Mock 版本（自包含 Mock 数据，不接 store/api）。
#   同步到 ridgericetalk-win 后，组件中引用的 ../types、Mock 数据、回调 props
#   与 ridgericetalk-win 的 @stores/* / @shared/api-core / window.electronAPI 不兼容，
#   因此同步后需手动适配 store 接入（替换 import、接入真实 store、调整 props）。
#   本脚本只负责传输文件，不做语义改写。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SRC="$ROOT/web-win/src/components"
DST="$ROOT/ridgericetalk-win/src/renderer/components"
STYLES_SRC="$ROOT/web-win/src/styles.css"
STYLES_DST="$ROOT/ridgericetalk-win/src/renderer/styles.css"

# 1. 检查源目录
if [ ! -d "$SRC" ]; then
  echo "ERROR: 源目录不存在: $SRC" >&2
  echo "       请确认 web-win/ 位于项目根目录。" >&2
  exit 1
fi
if [ ! -d "$DST" ]; then
  echo "ERROR: 目标目录不存在: $DST" >&2
  exit 1
fi

# 2. 列出待同步组件
echo "=== 待同步组件 ($SRC) ==="
shopt -s nullglob
comp_files=("$SRC"/*.tsx)
shopt -u nullglob
if [ "${#comp_files[@]}" -eq 0 ]; then
  echo "  源目录无 .tsx 文件"
  exit 0
fi
for f in "${comp_files[@]}"; do
  echo "  $(basename "$f")"
done

# 3. 差异预览
echo ""
echo "=== 差异预览 ==="
changed=0
new_count=0
mod_count=0
for f in "${comp_files[@]}"; do
  name="$(basename "$f")"
  dst="$DST/$name"
  if [ ! -f "$dst" ]; then
    echo "  [新增] $name"
    changed=1
    new_count=$((new_count + 1))
  elif ! diff -q "$f" "$dst" >/dev/null 2>&1; then
    line_diff=$(diff "$f" "$dst" | grep -c '^[<>]' || true)
    echo "  [修改] $name (${line_diff} 行差异)"
    changed=1
    mod_count=$((mod_count + 1))
  fi
done

# styles.css 差异
styles_changed=0
if [ -f "$STYLES_SRC" ]; then
  if [ ! -f "$STYLES_DST" ]; then
    echo "  [新增] styles.css"
    changed=1
    styles_changed=1
  elif ! diff -q "$STYLES_SRC" "$STYLES_DST" >/dev/null 2>&1; then
    line_diff=$(diff "$STYLES_SRC" "$STYLES_DST" | grep -c '^[<>]' || true)
    echo "  [修改] styles.css (${line_diff} 行差异)"
    changed=1
    styles_changed=1
  fi
fi

if [ "$changed" = "0" ]; then
  echo "无差异，无需同步"
  exit 0
fi

echo ""
echo "汇总: 新增 ${new_count} · 修改 ${mod_count} · styles.css $([ "$styles_changed" = "1" ] && echo '有变更' || echo '无变更')"

# 4. 确认
echo ""
echo "注意: web-win 组件为 Mock 版本，同步后需手动适配 ridgericetalk-win 的 store/api 接入。"
read -r -p "确认同步以上文件到 ridgericetalk-win？(y/N) " ans
if [ "$ans" != "y" ] && [ "$ans" != "Y" ]; then
  echo "已取消"
  exit 0
fi

# 5. 执行同步
echo ""
echo "=== 执行同步 ==="
for f in "${comp_files[@]}"; do
  cp "$f" "$DST/"
  echo "  已同步 $(basename "$f")"
done
if [ -f "$STYLES_SRC" ] && [ "$styles_changed" = "1" ]; then
  cp "$STYLES_SRC" "$STYLES_DST"
  echo "  已同步 styles.css"
fi

echo ""
echo "同步完成。"
echo "下一步:"
echo "  1. 手动适配组件: 替换 ../types -> @shared/types、@stores/*、@shared/api-core、window.electronAPI"
echo "  2. 验证构建: cd ridgericetalk-win && npm run build"
echo "  3. 类型检查: cd ridgericetalk-win && npx tsc --noEmit"
