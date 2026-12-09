// Vite 的 `?worker` 导入类型声明。
//
// 为什么不直接 `/// <reference types="vite/client" />`：本项目 tsconfig 至今未引入
// vite/client，一次性打开它的全部全局声明（*.css、import.meta.env、各类资源模块）
// 会扩大本次改动的爆炸半径。这里只声明实际用到的 worker 导入形式。
declare module '*?worker' {
  const workerConstructor: new (options?: { name?: string }) => Worker
  export default workerConstructor
}

// Vite 的 `?url` 导入类型声明（DES-20261007-01 事件提示音：wav 资产以 URL 形式导入）。
// 同样不整体引入 vite/client——只声明事件提示音用到的资源 URL 导入形式。
declare module '*?url' {
  const url: string
  export default url
}
