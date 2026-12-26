import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { RotateIcon } from '../icons'
import { optimizePhoto, rotatedSize } from '../utils'
import type { CropRect } from '../utils'
import { Modal } from './Modal'

/** Fixed slab or card frames you move the photo under, or a free crop box with draggable edges. */
export type CropShape = 'slab' | 'card' | 'manual'

const SHAPE_LABELS: Record<CropShape, string> = { slab: 'Slab', card: 'Card', manual: 'Manual' }

// Width / height. Raw cards are 2.5" x 3.5"; a PSA slab, label included, is about 3.125" x 5.375".
const ASPECT: Record<Exclude<CropShape, 'manual'>, number> = { card: 2.5 / 3.5, slab: 3.125 / 5.375 }
// How much of the viewport the frame takes up, leaving a margin of photo visible around it.
const FRAME_FILL = 0.88
// Zoom limit, relative to the smallest zoom that still fills the frame.
const MAX_ZOOM = 6
// Manual mode shows the whole photo, leaving room around it for the edge handles.
const MANUAL_FILL = 0.92
// Smallest manual crop, in screen pixels.
const MIN_CROP_PX = 40
// The Straighten slider's range either way, in degrees; the 90° button covers bigger turns.
const MAX_TILT = 45

type Size = { width: number; height: number }
type Point = { x: number; y: number }
/** Photo zoom (screen px per photo px) and the offset of its center from the viewport's center. */
type View = { scale: number } & Point
/** Manual crop box as fractions (0-1) of the photo, so it survives the viewport resizing. */
type Box = { x: number; y: number; w: number; h: number }
type Edge = 'top' | 'right' | 'bottom' | 'left'

type PhotoCropperProps = {
  /** e.g. "front", for the title "Crop front photo". */
  label: string
  /** The full-size photo, as taken. */
  photo: Blob
  shape: CropShape
  onShapeChange: (shape: CropShape) => void
  /** Gets the cropped (or full, if skipped) photo, resized and re-encoded for upload. */
  onDone: (photo: Blob) => void
  onCancel: () => void
  /** Renders without its own modal, for use inside another one (e.g. the card details). */
  bare?: boolean
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * Crops a photo: pan and pinch it under a slab- or card-shaped frame, or (Manual) drag the edges
 * of a crop box over the whole photo.
 */
export function PhotoCropper({ label, photo, shape, onShapeChange, onDone, onCancel, bare = false }: PhotoCropperProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const pointers = useRef(new Map<number, Point>())
  const [src] = useState(() => URL.createObjectURL(photo))
  const [image, setImage] = useState<Size | null>(null)
  const [box, setBox] = useState<Size | null>(null)
  const [view, setView] = useState<View | null>(null)
  const [manual, setManual] = useState<Box>({ x: 0, y: 0, w: 1, h: 1 })
  // Rotation (clockwise): quarter turns from the 90° button plus the Straighten slider's tilt.
  const [quarterTurns, setQuarterTurns] = useState(0)
  const [tilt, setTilt] = useState(0)
  const drag = useRef<{ edge: Edge | 'move'; x: number; y: number; start: Box } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const observer = new ResizeObserver(([entry]) =>
      setBox({ width: entry.contentRect.width, height: entry.contentRect.height })
    )
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

  const isManual = shape === 'manual'
  const rotation = quarterTurns * 90 + tilt
  const radians = (rotation * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  // The rotated photo's bounding box: what Manual mode shows and crops, and the crop's coordinates.
  const bounds = image && rotatedSize(image.width, image.height, rotation)
  const aspect = isManual ? 1 : ASPECT[shape]
  const frame: Size | null = box && {
    width: Math.min(box.height * FRAME_FILL, (box.width * FRAME_FILL) / aspect) * aspect,
    height: Math.min(box.height * FRAME_FILL, (box.width * FRAME_FILL) / aspect),
  }
  // The frame as the photo sees it: turned the other way, measured along the photo's own edges by
  // the box around it. Keeping that box on the photo keeps the frame clear of the rotated corners.
  const frameOnPhoto: Size | null = frame && rotatedSize(frame.width, frame.height, rotation)
  const minScale =
    image && frameOnPhoto ? Math.max(frameOnPhoto.width / image.width, frameOnPhoto.height / image.height) : 1

  // Keeps the frame covered by the photo. Applied on every render, so switching to a different
  // frame shape or rotation re-fits the photo without any extra bookkeeping.
  const fit = (next: View): View => {
    if (!image || !frameOnPhoto) return next
    const scale = clamp(next.scale, minScale, minScale * MAX_ZOOM)
    // Clamps the offset along the photo's own (rotated) axes, then turns it back to the screen's.
    const maxX = (image.width * scale - frameOnPhoto.width) / 2
    const maxY = (image.height * scale - frameOnPhoto.height) / 2
    const alongX = clamp(next.x * cos + next.y * sin, -maxX, maxX)
    const alongY = clamp(-next.x * sin + next.y * cos, -maxY, maxY)
    return { scale, x: alongX * cos - alongY * sin, y: alongX * sin + alongY * cos }
  }

  // Starts fully zoomed out (zoom slider at its minimum), the photo just covering the frame.
  const resolve = (stored: View | null) => fit(stored ?? { scale: minScale, x: 0, y: 0 })
  const current = resolve(view)

  /** Zooms by `factor` around a point given relative to the viewport's center. */
  const zoomAt = (from: View, point: Point, factor: number): View => {
    const scale = clamp(from.scale * factor, minScale, minScale * MAX_ZOOM)
    const ratio = scale / from.scale
    return { scale, x: point.x - (point.x - from.x) * ratio, y: point.y - (point.y - from.y) * ratio }
  }

  const relativePoint = (event: PointerEvent): Point => {
    const rect = viewportRef.current!.getBoundingClientRect()
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 }
  }

  const handlePointerDown = (event: PointerEvent) => {
    if (isManual) return
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, relativePoint(event))
  }

  const handlePointerMove = (event: PointerEvent) => {
    const previous = pointers.current.get(event.pointerId)
    if (!previous) return
    const before = [...pointers.current.values()]
    pointers.current.set(event.pointerId, relativePoint(event))
    const after = [...pointers.current.values()]

    // Several moves can arrive before a re-render, so each builds on the latest view, not `current`.
    if (after.length === 1) {
      setView((stored) => {
        const from = resolve(stored)
        return fit({ ...from, x: from.x + after[0].x - before[0].x, y: from.y + after[0].y - before[0].y })
      })
      return
    }
    // Pinch: zoom around the midpoint of the first two fingers and follow it as it moves.
    const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) || 1
    const midBefore = mid(before[0], before[1])
    const midAfter = mid(after[0], after[1])
    const factor = distance(after[0], after[1]) / distance(before[0], before[1])
    setView((stored) => {
      const zoomed = zoomAt(resolve(stored), midBefore, factor)
      return fit({ ...zoomed, x: zoomed.x + midAfter.x - midBefore.x, y: zoomed.y + midAfter.y - midBefore.y })
    })
  }

  const handlePointerUp = (event: PointerEvent) => {
    pointers.current.delete(event.pointerId)
  }

  // Manual mode: the whole (rotated) photo, fitted inside the viewport.
  const fitted =
    bounds && box
      ? (() => {
          const scale = Math.min(box.width / bounds.width, box.height / bounds.height) * MANUAL_FILL
          const width = bounds.width * scale
          const height = bounds.height * scale
          return { scale, width, height, left: (box.width - width) / 2, top: (box.height - height) / 2 }
        })()
      : null

  // Each move is measured from where the drag started, so fast moves never lose ground.
  const startDrag = (edge: Edge | 'move') => (event: PointerEvent) => {
    event.stopPropagation()
    drag.current = { edge, x: event.clientX, y: event.clientY, start: manual }
    // Keeps the drag going when the pointer slips off the thin handle (fails only for stray pointers).
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // The drag still works while the pointer stays over the crop box.
    }
  }

  const handleDragMove = (event: PointerEvent) => {
    const current = drag.current
    if (!current || !fitted) return
    const dx = (event.clientX - current.x) / fitted.width
    const dy = (event.clientY - current.y) / fitted.height
    const minW = MIN_CROP_PX / fitted.width
    const minH = MIN_CROP_PX / fitted.height
    const r = current.start
    let next: Box
    if (current.edge === 'left') {
      const x = clamp(r.x + dx, 0, r.x + r.w - minW)
      next = { ...r, x, w: r.w + r.x - x }
    } else if (current.edge === 'right') {
      next = { ...r, w: clamp(r.w + dx, minW, 1 - r.x) }
    } else if (current.edge === 'top') {
      const y = clamp(r.y + dy, 0, r.y + r.h - minH)
      next = { ...r, y, h: r.h + r.y - y }
    } else if (current.edge === 'bottom') {
      next = { ...r, h: clamp(r.h + dy, minH, 1 - r.y) }
    } else {
      next = { ...r, x: clamp(r.x + dx, 0, 1 - r.w), y: clamp(r.y + dy, 0, 1 - r.h) }
    }
    setManual(next)
  }

  const endDrag = () => {
    drag.current = null
  }

  const finish = async (crop?: CropRect) => {
    setBusy(true)
    setError(null)
    try {
      onDone(await optimizePhoto(photo, undefined, crop, rotation))
    } catch {
      setError("Couldn't process that photo")
      setBusy(false)
    }
  }

  // The frame sits in the viewport's center; map its edges back onto the rotated photo's bounding
  // box, in the photo's own pixels (the box shares the photo's center).
  const cropRect = (): CropRect | undefined => {
    if (!bounds || !frame) return undefined
    if (isManual) {
      return { x: manual.x * bounds.width, y: manual.y * bounds.height, width: manual.w * bounds.width, height: manual.h * bounds.height }
    }
    const { scale, x, y } = current
    return {
      x: bounds.width / 2 + (-frame.width / 2 - x) / scale,
      y: bounds.height / 2 + (-frame.height / 2 - y) / scale,
      width: frame.width / scale,
      height: frame.height / scale,
    }
  }

  const imageTransform = isManual
    ? `translate(-50%, -50%) rotate(${rotation}deg) scale(${fitted?.scale ?? 1})`
    : `translate(-50%, -50%) translate(${current.x}px, ${current.y}px) rotate(${rotation}deg) scale(${current.scale})`

  const turn = () => {
    setQuarterTurns((turns) => (turns + 1) % 4)
    // The crop box is kept as fractions of the photo's bounding box, which a quarter turn reshapes.
    setManual({ x: 0, y: 0, w: 1, h: 1 })
  }

  const content = (
    <div className="photo-cropper">
      <div className="photo-cropper__toolbar">
        <div className="segmented segmented--compact" role="group" aria-label="Crop shape">
          {(['slab', 'card', 'manual'] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={`segmented__option${shape === option ? ' segmented__option--active' : ''}`}
              aria-pressed={shape === option}
              onClick={() => onShapeChange(option)}
            >
              {SHAPE_LABELS[option]}
            </button>
          ))}
        </div>

        <button type="button" className="button button--icon button--ghost photo-cropper__rotate" onClick={turn}>
          <RotateIcon />
          <span className="visually-hidden">Rotate 90°</span>
        </button>
      </div>

      <div
        ref={viewportRef}
        className="photo-cropper__viewport"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <img
          src={src}
          alt={`${label} photo`}
          draggable={false}
          onLoad={(event) => {
            setImage({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
            // Measure now too, in case the resize observer hasn't reported yet.
            const rect = viewportRef.current?.getBoundingClientRect()
            if (rect) setBox((current) => current ?? { width: rect.width, height: rect.height })
          }}
          style={image ? { width: image.width, height: image.height, transform: imageTransform } : { visibility: 'hidden' }}
        />
        {!isManual && frame && <div className="photo-cropper__frame" style={{ width: frame.width, height: frame.height }} />}
        {isManual && fitted && (
          <div
            className="photo-cropper__box"
            style={{
              left: fitted.left + manual.x * fitted.width,
              top: fitted.top + manual.y * fitted.height,
              width: manual.w * fitted.width,
              height: manual.h * fitted.height,
            }}
            onPointerDown={startDrag('move')}
            onPointerMove={handleDragMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            {(['top', 'right', 'bottom', 'left'] as const).map((edge) => (
              <div key={edge} className={`photo-cropper__edge photo-cropper__edge--${edge}`} onPointerDown={startDrag(edge)} />
            ))}
          </div>
        )}
      </div>

      <div className="photo-cropper__slider">
        <label className="photo-cropper__slider-label" htmlFor="photo-cropper-tilt">
          <span className="muted">Straighten</span>
          <span className="muted">{tilt > 0 ? '+' : ''}{tilt}°</span>
        </label>
        <input
          id="photo-cropper-tilt"
          type="range"
          min={-MAX_TILT}
          max={MAX_TILT}
          step={0.5}
          value={tilt}
          onChange={(event) => setTilt(Number(event.target.value))}
          // Double-clicking snaps back to level.
          onDoubleClick={() => setTilt(0)}
        />
      </div>
      {!isManual && (
        <label className="photo-cropper__slider">
          <span className="muted photo-cropper__slider-label">Zoom</span>
          <input
            type="range"
            min={1}
            max={MAX_ZOOM}
            step={0.01}
            value={current.scale / minScale}
            onChange={(event) => setView(fit(zoomAt(current, { x: 0, y: 0 }, (Number(event.target.value) * minScale) / current.scale)))}
          />
        </label>
      )}
      <p className="muted photo-cropper__hint">
        {isManual ? 'Drag the edges to crop, or drag inside the box to move it.' : `Drag and pinch to fit the ${shape} inside the frame.`}
      </p>

      {error && <p className="notice notice--error notice--flush" role="alert">{error}</p>}
      <div className="card-form__actions">
        <button type="button" className="button button--ghost" disabled={busy} onClick={() => finish()}>
          Use full photo
        </button>
        {bare && (
          <button type="button" className="button button--ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="button" className="button button--primary" disabled={busy || !image} onClick={() => finish(cropRect())}>
          {busy ? 'Cropping…' : 'Crop'}
        </button>
      </div>
    </div>
  )

  return bare ? (
    content
  ) : (
    <Modal title={`Crop ${label} photo`} onClose={onCancel}>
      {content}
    </Modal>
  )
}
