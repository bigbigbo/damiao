import Lightbox from 'yet-another-react-lightbox'
import Counter from 'yet-another-react-lightbox/plugins/counter'
import Zoom from 'yet-another-react-lightbox/plugins/zoom'

export interface LightboxSlide {
  readonly src: string
  readonly alt: string
  readonly title?: string
}

export interface AssetLightboxProps {
  readonly open: boolean
  readonly index: number
  readonly slides: ReadonlyArray<LightboxSlide>
  readonly onClose: () => void
  readonly onIndexChange?: (index: number) => void
}

export function AssetLightbox({
  open,
  index,
  slides,
  onClose,
  onIndexChange,
}: AssetLightboxProps) {
  if (!open || slides.length === 0) return null

  const single = slides.length <= 1
  return (
    <Lightbox
      open={open}
      close={onClose}
      index={index}
      slides={slides.map((slide) => ({ src: slide.src, alt: slide.alt }))}
      plugins={single ? [Zoom] : [Zoom, Counter]}
      controller={{ closeOnBackdropClick: true }}
      carousel={{ finite: single, padding: '48px' }}
      zoom={{ maxZoomPixelRatio: 4, scrollToZoom: true }}
      on={onIndexChange ? { view: ({ index: nextIndex }) => onIndexChange(nextIndex) } : undefined}
      render={single ? { buttonPrev: () => null, buttonNext: () => null } : undefined}
    />
  )
}
