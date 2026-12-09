import { useState, useEffect } from 'react'
import Lightbox from 'yet-another-react-lightbox'
import Video from 'yet-another-react-lightbox/plugins/video'
import Zoom from 'yet-another-react-lightbox/plugins/zoom'
import Download from 'yet-another-react-lightbox/plugins/download'
import Counter from 'yet-another-react-lightbox/plugins/counter'
import 'yet-another-react-lightbox/styles.css'
import 'yet-another-react-lightbox/plugins/counter.css'
import { downloadBlob } from '@shared/api-core'

export interface MediaLightboxSlide {
  type: 'image' | 'video'
  src?: string
  alt?: string
  sources?: { src: string; type: string }[]
  poster?: string
  fileName: string
  attachmentId: string
  width?: number
  height?: number
  srcSet?: { src: string; width: number; height: number }[]
}

interface MediaLightboxProps {
  open: boolean
  close: () => void
  slides: MediaLightboxSlide[]
  startIndex: number
}

export function MediaLightbox({ open, close, slides, startIndex }: MediaLightboxProps) {
  const [index, setIndex] = useState(startIndex)

  useEffect(() => {
    if (open) setIndex(startIndex)
  }, [open, startIndex])

  const downloadPlugin = {
    download: async ({ slide, saveAs }: any) => {
      const s = slide as MediaLightboxSlide
      if (s.attachmentId) {
        const blob = await downloadBlob(`/api/channel-files/${s.attachmentId}`)
        saveAs(blob, s.fileName)
      } else {
        saveAs(s.src || s.sources?.[0]?.src || '', s.fileName)
      }
    },
  }

  return (
    <Lightbox
      open={open}
      close={close}
      slides={slides as any}
      index={index}
      plugins={[Video, Zoom, Download, Counter]}
      video={{ controls: true, playsInline: true, autoPlay: false, preload: 'metadata' }}
      zoom={{ scrollToZoom: true }}
      counter={{
        container: { style: { top: 16, bottom: 'unset' } },
      }}
      download={downloadPlugin as any}
      on={{
        view: ({ index: nextIndex }) => setIndex(nextIndex),
      }}
    />
  )
}
