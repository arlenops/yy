import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import css from './Image.module.css'

export interface ModelDirectoryStoreLike {
  getSnapshot(): { current?: { provider?: string; model?: string } | null }
  subscribe(listener: () => void): () => void
}

interface GalleryItem {
  id: string
  fileName: string
  url: string
  mimeType?: string
  model?: string
  size?: string
  savedWorkspacePath?: string
}

interface ImageFenceMeta {
  prompt?: string
  model?: string
  size?: string
  revisedPrompt?: string
  error?: string
  images?: GalleryItem[]
}

const SIZE_OPTIONS = [
  { value: '1024x1024', short: '1:1', title: '1:1 方图', dim: '1024×1024', rw: 12, rh: 12 },
  { value: '1536x1024', short: '3:2', title: '3:2 横屏', dim: '1536×1024', rw: 15, rh: 10 },
  { value: '1024x1536', short: '2:3', title: '2:3 竖屏', dim: '1024×1536', rw: 10, rh: 15 },
] as const

function formatDim(size?: string): string {
  return size ? size.replace(/(\d+)\s*[xX]\s*(\d+)/g, '$1×$2') : ''
}

function clampScale(next: number): number {
  return Math.max(0.5, Math.min(4, Math.round(next * 100) / 100))
}

function SparkEditIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6Z" />
      <path d="M12.6 2.2v2.2M11.5 3.3h2.2" />
    </svg>
  )
}

function DownloadIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v7.5" />
      <path d="M4.8 7.2 8 10.4l3.2-3.2" />
      <path d="M2.8 11.8v1a1.2 1.2 0 0 0 1.2 1.2h8a1.2 1.2 0 0 0 1.2-1.2v-1" />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </svg>
  )
}

function ExpandIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.8 2.8h3.4v3.4" />
      <path d="M13.2 2.8 9.2 6.8" />
      <path d="M6.2 13.2H2.8V9.8" />
      <path d="M2.8 13.2 6.8 9.2" />
    </svg>
  )
}

function ZoomInIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.4 10.4 3.1 3.1" />
      <path d="M7 5v4M5 7h4" />
    </svg>
  )
}

function ZoomOutIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.4 10.4 3.1 3.1" />
      <path d="M5 7h4" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

export function YycodeImageFence({ code, streaming }: { code: string; streaming?: boolean }) {
  const [previewItem, setPreviewItem] = useState<GalleryItem | null>(null)
  const [scale, setScale] = useState(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const lightboxRef = useRef<HTMLDivElement | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  const applyScale = (next: number) => {
    const clamped = clampScale(next)
    setScale(clamped)
    if (clamped <= 1) setPan({ x: 0, y: 0 })
  }

  const openPreview = (item: GalleryItem) => {
    setScale(1)
    setPan({ x: 0, y: 0 })
    setDragging(false)
    dragRef.current = null
    setPreviewItem(item)
  }

  const closePreview = () => {
    setPreviewItem(null)
    setScale(1)
    setPan({ x: 0, y: 0 })
    setDragging(false)
    dragRef.current = null
  }

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!previewItem) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closePreview()
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        setScale((s) => {
          const next = clampScale(s + 0.25)
          if (next <= 1) setPan({ x: 0, y: 0 })
          return next
        })
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        setScale((s) => {
          const next = clampScale(s - 0.25)
          if (next <= 1) setPan({ x: 0, y: 0 })
          return next
        })
      } else if (e.key === '0') {
        e.preventDefault()
        setScale(1)
        setPan({ x: 0, y: 0 })
      }
    }
    const el = lightboxRef.current
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const delta = e.deltaY < 0 ? 0.2 : -0.2
      setScale((s) => {
        const next = clampScale(s + delta)
        if (next <= 1) setPan({ x: 0, y: 0 })
        return next
      })
    }
    window.addEventListener('keydown', onKey)
    el?.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('keydown', onKey)
      el?.removeEventListener('wheel', onWheel)
    }
  }, [previewItem])

  let meta: ImageFenceMeta | null = null
  if (!streaming) {
    try {
      meta = JSON.parse(code) as ImageFenceMeta
    } catch {
      meta = null
    }
  }

  if (streaming || !meta) {
    return (
      <div className={css.gallery}>
        <div className={css.skeleton}>正在生成图片，请稍候…</div>
      </div>
    )
  }

  if (meta.error) {
    const needRecharge = meta.error.includes('积分') || meta.error.includes('充值') || meta.error.includes('额度')
    return (
      <div className={css.errorCard} role="alert">
        <span>{meta.error}</span>
        {needRecharge && (
          <button
            type="button"
            className={css.rechargeLink}
            onClick={() => window.open('https://chat.dkai.top/list/#/home?yycode=1', '_blank', 'noopener,noreferrer')}
          >
            前往充值
          </button>
        )}
      </div>
    )
  }

  const images = meta.images ?? []
  if (images.length === 0) {
    return (
      <div className={css.errorCard} role="alert">
        <span>{meta.revisedPrompt || '未收到图片结果，请换个描述或模型重试'}</span>
      </div>
    )
  }

  const flashNotice = (text: string) => {
    setNotice(text)
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice((prev) => (prev === text ? null : prev))
      noticeTimerRef.current = null
    }, 2400)
  }

  const handleDownloadImage = (item: GalleryItem) => {
    const link = document.createElement('a')
    link.href = `${item.url}?download=1`
    link.download = item.fileName || 'yycode-image.png'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    flashNotice('已开始保存图片')
  }

  const handleUseAsReference = async (item: GalleryItem, fromLightbox = false) => {
    if (fromLightbox) closePreview()
    try {
      const resp = await fetch(item.url, { credentials: 'same-origin' })
      const blob = await resp.blob()
      const file = new File([blob], item.fileName || 'yycode-ref.png', {
        type: item.mimeType || blob.type || 'image/png',
      })
      const dt = new DataTransfer()
      dt.items.add(file)
      // Ensure the event target is outside editable controls so ui-conversation's global paste intake captures it.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      const ev = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      })
      document.dispatchEvent(ev)
      flashNotice('已添加为参考图，直接输入修改要求即可')
    } catch {
      flashNotice('添加参考图失败，请右键保存后拖入输入框')
    }
  }

  const handleCopyImage = async (item: GalleryItem) => {
    try {
      const resp = await fetch(item.url, { credentials: 'same-origin' })
      const blob = await resp.blob()
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
        flashNotice('已复制图片')
        return
      }
      flashNotice('当前环境不支持直接复制图片，请点击保存')
    } catch {
      flashNotice('复制失败，请点击保存')
    }
  }

  const handleImgPointerDown = (e: ReactPointerEvent<HTMLImageElement>) => {
    if (scale <= 1 || e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    }
    setDragging(true)
  }

  const handleImgPointerMove = (e: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    setPan({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    })
  }

  const handleImgPointerEnd = (e: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    dragRef.current = null
    setDragging(false)
  }

  const previewMetaText = previewItem
    ? [meta.model || previewItem.model, formatDim(meta.size || previewItem.size)].filter(Boolean).join(' · ')
    : ''

  return (
    <div className={css.gallery}>
      {images.map((item) => {
        const metaText = [meta.model || item.model, formatDim(meta.size || item.size)].filter(Boolean).join(' · ')
        return (
          <div key={item.id} className={css.card}>
            <div className={css.imageStage}>
              <img
                src={item.url}
                alt={meta.prompt || 'YYcode 生成图片'}
                className={css.image}
                onClick={() => openPreview(item)}
              />
              <button
                type="button"
                className={css.zoomHint}
                aria-label="查看大图"
                onClick={() => openPreview(item)}
              >
                <ExpandIcon />
                <span>查看大图</span>
              </button>
            </div>
            <div className={css.footerRow}>
              <span className={css.metaInfo}>{metaText}</span>
              <div className={css.actions}>
                <button
                  type="button"
                  className={`${css.actionBtn} ${css.actionPrimary}`}
                  onClick={() => void handleUseAsReference(item)}
                >
                  <SparkEditIcon />
                  <span>继续改图</span>
                </button>
                <button
                  type="button"
                  className={css.actionBtn}
                  onClick={() => handleDownloadImage(item)}
                >
                  <DownloadIcon />
                  <span>保存</span>
                </button>
                <button
                  type="button"
                  className={css.actionBtn}
                  onClick={() => void handleCopyImage(item)}
                >
                  <CopyIcon />
                  <span>复制</span>
                </button>
              </div>
            </div>
            {item.savedWorkspacePath && (
              <div className={css.savedPath}>已同步保存：{item.savedWorkspacePath}</div>
            )}
          </div>
        )
      })}
      {!previewItem && notice && <div className={css.toast}>{notice}</div>}

      {previewItem && typeof document !== 'undefined' && createPortal(
        <div
          ref={lightboxRef}
          className={css.lightbox}
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={(e) => {
            if (e.target === e.currentTarget) closePreview()
          }}
        >
          <div className={css.lightboxTop}>
            {previewMetaText ? (
              <div className={css.lightboxBadge}>{previewMetaText}</div>
            ) : (
              <span />
            )}
            <button
              type="button"
              className={css.lightboxClose}
              aria-label="关闭预览"
              onClick={closePreview}
            >
              <CloseIcon />
            </button>
          </div>

          <div
            className={css.lightboxStage}
            onClick={(e) => {
              if (e.target === e.currentTarget) closePreview()
            }}
          >
            <img
              src={previewItem.url}
              alt={meta.prompt || '大图预览'}
              draggable={false}
              className={css.lightboxImg}
              style={{
                transform: `translate3d(${String(pan.x)}px, ${String(pan.y)}px, 0) scale(${String(scale)})`,
                cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
                transition: dragging ? 'none' : 'transform 0.16s ease-out',
              }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                e.stopPropagation()
                if (scale > 1.05) {
                  applyScale(1)
                } else {
                  setScale(2)
                  setPan({ x: 0, y: 0 })
                }
              }}
              onPointerDown={handleImgPointerDown}
              onPointerMove={handleImgPointerMove}
              onPointerUp={handleImgPointerEnd}
              onPointerCancel={handleImgPointerEnd}
            />
          </div>

          {notice && <div className={css.lightboxToast}>{notice}</div>}

          <div className={css.lightboxBar} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={css.lightboxToolBtn}
              aria-label="缩小"
              title="缩小 (−)"
              disabled={scale <= 0.5}
              onClick={() => applyScale(scale - 0.25)}
            >
              <ZoomOutIcon />
            </button>
            <button
              type="button"
              className={css.lightboxZoomLabel}
              title="重置为 100% (0)"
              onClick={() => applyScale(1)}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              className={css.lightboxToolBtn}
              aria-label="放大"
              title="放大 (+)"
              disabled={scale >= 4}
              onClick={() => applyScale(scale + 0.25)}
            >
              <ZoomInIcon />
            </button>

            <span className={css.lightboxDivider} aria-hidden="true" />

            <button
              type="button"
              className={`${css.lightboxActionBtn} ${css.lightboxActionPrimary}`}
              onClick={() => void handleUseAsReference(previewItem, true)}
            >
              <SparkEditIcon />
              <span>继续改图</span>
            </button>
            <button
              type="button"
              className={css.lightboxActionBtn}
              onClick={() => handleDownloadImage(previewItem)}
            >
              <DownloadIcon />
              <span>保存</span>
            </button>
            <button
              type="button"
              className={css.lightboxActionBtn}
              onClick={() => void handleCopyImage(previewItem)}
            >
              <CopyIcon />
              <span>复制</span>
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

function RatioGlyph({ w, h }: { w: number; h: number }) {
  const maxDim = Math.max(w, h)
  const sw = Math.max(7, Math.round((w / maxDim) * 12))
  const sh = Math.max(7, Math.round((h / maxDim) * 12))
  return (
    <span
      className={css.ratioGlyph}
      style={{ width: sw, height: sh }}
      aria-hidden="true"
    />
  )
}

function ChevronDownIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.14s ease' }}
      aria-hidden="true"
    >
      <path d="M4.5 6.5 8 10l3.5-3.5" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  )
}

export function YycodeImageSizeDock(props: { modelDirectory?: ModelDirectoryStoreLike }) {
  const [size, setSize] = useState<string>('1024x1024')
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const modelDir = props.modelDirectory
  const provider = useSyncExternalStore(
    (cb) => (modelDir ? modelDir.subscribe(cb) : () => undefined),
    () => modelDir?.getSnapshot().current?.provider ?? '',
    () => '',
  )

  useEffect(() => {
    void fetch('/api/yycode/images/prefs', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { size?: string } | null) => {
        if (data?.size) setSize(data.size)
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (provider !== 'yycode-draw') return null

  const active = SIZE_OPTIONS.find((o) => o.value === size) ?? SIZE_OPTIONS[0]

  const updateSize = (next: string) => {
    setSize(next)
    setOpen(false)
    void fetch('/api/yycode/images/prefs', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ size: next }),
    }).catch(() => undefined)
  }

  return (
    <div ref={wrapRef} className={css.ratioWrap}>
      <button
        type="button"
        className={css.ratioTrigger}
        data-open={open || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`画幅比例：${active.title}（${active.dim}）`}
        onClick={() => setOpen((v) => !v)}
      >
        <RatioGlyph w={active.rw} h={active.rh} />
        <span className={css.ratioTriggerLabel}>{active.short}</span>
        <ChevronDownIcon open={open} />
      </button>

      {open && (
        <div className={css.ratioMenu} role="menu" aria-label="画幅比例">
          <div className={css.ratioMenuHead}>画幅比例</div>
          {SIZE_OPTIONS.map((opt) => {
            const isActive = opt.value === active.value
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={isActive}
                className={`${css.ratioOption}${isActive ? ` ${css.ratioOptionActive}` : ''}`}
                onClick={() => updateSize(opt.value)}
              >
                <span className={css.ratioOptionPreview}>
                  <RatioGlyph w={opt.rw} h={opt.rh} />
                </span>
                <span className={css.ratioOptionText}>
                  <span className={css.ratioOptionTitle}>{opt.title}</span>
                  <span className={css.ratioOptionDim}>{opt.dim}</span>
                </span>
                {isActive && (
                  <span className={css.ratioCheck}>
                    <CheckIcon />
                  </span>
                )}
              </button>
            )
          })}
          <div className={css.ratioMenuFoot}>支持拖入或粘贴图片直接改图</div>
        </div>
      )}
    </div>
  )
}
