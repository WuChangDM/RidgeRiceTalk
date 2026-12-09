#!/usr/bin/env node
// 将 web/shared 的源码同步到 ridgericetalk-win/src/shared。
// web/shared 是唯一共享源，Windows 端不再追加独立补丁，避免 API 和类型产生两套事实。
import { copyFileSync, mkdirSync, existsSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 兼容两种布局：开发多仓布局（../web/shared）与 RidgeRiceTalk monorepo（../server/web/shared）
const CANDIDATES = [
  join(__dirname, '..', '..', 'web', 'shared'),
  join(__dirname, '..', '..', 'server', 'web', 'shared'),
]
const SRC = CANDIDATES.find((p) => existsSync(p)) || CANDIDATES[0]
const DST = join(__dirname, '..', 'src', 'shared')
const FILES = ['api-core.ts', 'types.ts', 'errors.ts', 'useModalFocus.ts']

console.log(`Syncing shared from ${SRC} to ${DST}`)

if (!existsSync(SRC)) {
  console.error(`ERROR: Source directory ${SRC} not found. Is web/ repo checked out alongside ridgericetalk-win/?`)
  process.exit(1)
}

mkdirSync(DST, { recursive: true })
for (const file of FILES) {
  copyFileSync(join(SRC, file), join(DST, file))
}

console.log(`Done. ${FILES.length} files synced from the single shared source`)
