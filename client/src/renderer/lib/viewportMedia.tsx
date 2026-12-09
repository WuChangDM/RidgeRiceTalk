import { useEffect, useRef, useState, type CSSProperties } from 'react'

/**
 * B7 二期候选提前（M1 顺手批）：GIF 视口外暂停。
 *
 * 消息列表里正在播放的动画图（自定义表情 GIF / .gif 图片附件）滚出视口后，
 * Chromium 仍持续解码播放动画帧，长频道滚动时 CPU 白白消耗。
 *
 * 方案：IntersectionObserver 观察容器——视口外**卸载** <img>（浏览器随即停止
 * 动画帧解码），以首次加载记录的尺寸渲染等尺寸占位避免布局跳动；回到视口
 * 恢复挂载（动画从头播放，可接受）。src 的生成通道（fetchEmojiBlob→objectURL
 * 鉴权 blob / 附件直链）不做任何改动，仅在「是否挂载 img」上做视口门控。
 * 环境无 IntersectionObserver（极端内嵌场景）时降级为常挂载（行为同旧版）。
 */

/** 观察元素是否在视口内（rootMargin 预留 120px，滚动邻近时提前恢复挂载）。 */
export function useInViewport<T extends HTMLElement>(): { ref: React.RefObject<T | null>; inView: boolean } {
  const ref = useRef<T | null>(null)
  const [inView, setInView] = useState(true)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setInView(entry.isIntersecting)
      },
      { root: null, rootMargin: '120px', threshold: 0 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return { ref, inView }
}

/** 动画图文件名判定：.gif（大小写不敏感）。视频/静态图不受视口门控。 */
export function isAnimatedImageName(fileName: string): boolean {
  return /\.gif$/i.test(fileName || '')
}

/**
 * 视口外暂停的动画图。视口内正常渲染 <img>；首次 onLoad 记录实际渲染尺寸，
 * 视口外改渲染等尺寸占位（尺寸未知时保持挂载不暂停——宁可继续播放也不跳布局）。
 */
export function ViewportGifImage({ src, alt, style }: {
  src: string
  alt: string
  /** 透传给 <img> 的布局样式（maxWidth/maxHeight/objectFit 等） */
  style?: CSSProperties
}) {
  const { ref, inView } = useInViewport<HTMLSpanElement>()
  const sizeRef = useRef<{ w: number; h: number } | null>(null)

  const size = sizeRef.current
  return (
    <span ref={ref} style={{ display: 'block', lineHeight: 0 }}>
      {inView ? (
        <img
          src={src}
          alt={alt}
          style={style}
          onLoad={(e) => {
            const el = e.currentTarget
            const w = el.offsetWidth || el.naturalWidth
            const h = el.offsetHeight || el.naturalHeight
            if (w > 0 && h > 0) sizeRef.current = { w, h }
          }}
        />
      ) : size ? (
        // 等尺寸占位：保住滚动条与气泡布局，浏览器不再解码动画帧
        <span
          data-testid="viewport-gif-placeholder"
          aria-hidden="true"
          style={{ display: 'block', width: size.w, height: size.h, borderRadius: 6, background: 'var(--bg-tertiary)' }}
        />
      ) : (
        // 尺寸未记录（尚未加载完成就滚出视口）：保持挂载继续播放，onLoad 补记尺寸，
        // 下一次视口进出切换后即进入暂停门控
        <img
          src={src}
          alt={alt}
          style={style}
          onLoad={(e) => {
            const el = e.currentTarget
            const w = el.offsetWidth || el.naturalWidth
            const h = el.offsetHeight || el.naturalHeight
            if (w > 0 && h > 0) sizeRef.current = { w, h }
          }}
        />
      )}
    </span>
  )
}
