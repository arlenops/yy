export interface TriggerRectLike {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
  readonly width: number
}

export interface ViewportSize {
  readonly width: number
  readonly height: number
}

export interface PopoverPosition {
  readonly left: number
  readonly bottom: number
  readonly width: number
}

export function computePopoverPosition(
  rect: TriggerRectLike,
  viewport: ViewportSize,
  wide: boolean,
): PopoverPosition {
  if (wide) {
    const width = Math.max(240, Math.min(280, Math.round(rect.width)))
    const left = Math.max(8, Math.min(rect.left, viewport.width - width - 8))
    const bottom = Math.max(12, viewport.height - rect.top + 8)
    return { left, bottom, width }
  }
  const width = 248
  const left = Math.max(8, Math.min(rect.right + 10, viewport.width - width - 8))
  const bottom = Math.max(12, viewport.height - rect.bottom)
  return { left, bottom, width }
}
