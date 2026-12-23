import type { TextLayer, TextStyle } from "./types"
import { styleLineHeight, stylePx } from "./types"
import { fontCssFamily, getFamily, resolveVariant } from "./fonts"
import {
  emojiCssFamily,
  emojiFontMetrics,
  isEmojiGrapheme,
  segmentGraphemes,
  splitEmojiRuns,
  type TextRun,
} from "./emojiFonts"
import { complementColor } from "./color"

export type LineMetrics = {
  lines: string[]
  /** Max advance width across lines (for cursor positioning). */
  width: number
  /** Max ink width across lines (advance + glyph overhang). Used for canvas sizing. */
  inkWidth: number
  height: number
  lineHeightPx: number
}

/** Advance + ink extents of one line, relative to the glyph origin. */
export type StyledLineMetrics = {
  /** Total advance width (sum over runs). */
  width: number
  /** Ink reaching left of the origin (mirrors actualBoundingBoxLeft). */
  inkLeft: number
  /** Ink reaching right of the origin (mirrors actualBoundingBoxRight). */
  inkRight: number
}

/**
 * Returns the emoji/main runs of a line, or null when the whole line can be
 * painted with a single font. Null is the signal to take the fast path, which
 * must stay byte-for-byte identical to the pre-emoji renderer — so we bail out
 * before touching the segmenter whenever the user is on the system emoji font.
 * Unless there's an outline: emoji of any font need their own way of drawing it.
 */
function styledRuns(line: string, style: TextStyle): TextRun[] | null {
  if (style.emojiFamily === "system" && !outlineRadius(style)) return null
  if (line.length === 0) return null
  const runs = splitEmojiRuns(line)
  if (!runs.some((r) => r.emoji)) return null
  return runs
}

/**
 * Measures one line, switching fonts per emoji run when needed.
 *
 * Measurement always happens with textAlign forced to "start" so the
 * actualBoundingBox* values are reported relative to the glyph origin rather
 * than the caller's alignment point; both are restored before returning.
 */
export function measureStyledLine(
  ctx: CanvasRenderingContext2D,
  line: string,
  style: TextStyle,
): StyledLineMetrics {
  const prevAlign = ctx.textAlign
  ctx.textAlign = "start"
  const mainFont = cssFontShorthand(style)
  const runs = styledRuns(line, style)

  if (!runs) {
    ctx.font = mainFont
    const m = ctx.measureText(line)
    ctx.textAlign = prevAlign
    return {
      width: m.width,
      inkLeft: m.actualBoundingBoxLeft ?? 0,
      inkRight: m.actualBoundingBoxRight ?? m.width,
    }
  }

  // Run path: walk the advance cursor, tracking the union of every run's ink
  // box expressed in line-origin coordinates.
  const emojiFont = emojiFontShorthand(style)
  let x = 0
  let minX = Infinity
  let maxX = -Infinity
  for (const run of runs) {
    ctx.font = run.emoji ? emojiFont : mainFont
    const m = ctx.measureText(run.text)
    const left = x - (m.actualBoundingBoxLeft ?? 0)
    const right = x + (m.actualBoundingBoxRight ?? m.width)
    if (left < minX) minX = left
    if (right > maxX) maxX = right
    x += m.width
  }
  ctx.font = mainFont
  ctx.textAlign = prevAlign
  if (minX === Infinity) return { width: x, inkLeft: 0, inkRight: x }
  // inkLeft + inkRight stays the total ink extent, matching the fast path.
  return { width: x, inkLeft: -minX, inkRight: maxX }
}

/** Left-to-right placement of a line's emoji/main runs, relative to its start. */
export type StyledRunLayout = {
  runs: TextRun[]
  /** Advance offset of each run from the start of the line. */
  offsets: number[]
  /** Total advance of the line. */
  total: number
}

/**
 * Resolves the run layout of a line, or null when one font covers it. Exposed
 * so exporters that place glyphs themselves (SVG tspans) share the exact
 * geometry the canvas renderer uses.
 *
 * Leaves ctx.font on the main font; textAlign is untouched because advance
 * widths don't depend on it.
 */
export function styledRunLayout(
  ctx: CanvasRenderingContext2D,
  line: string,
  style: TextStyle,
): StyledRunLayout | null {
  const runs = styledRuns(line, style)
  if (!runs) return null
  const mainFont = cssFontShorthand(style)
  const emojiFont = emojiFontShorthand(style)
  const offsets: number[] = []
  let x = 0
  for (const run of runs) {
    ctx.font = run.emoji ? emojiFont : mainFont
    offsets.push(x)
    x += ctx.measureText(run.text).width
  }
  ctx.font = mainFont
  return { runs, offsets, total: x }
}

/** Where a line's leftmost glyph starts, given its anchor and total advance. */
export function alignStartX(
  style: TextStyle,
  anchorX: number,
  total: number,
): number {
  const shift = style.align === "center" ? 0.5 : style.align === "right" ? 1 : 0
  return anchorX - total * shift
}

/**
 * Draws one line at `anchorX` honouring style.align, switching fonts per emoji
 * run when needed. `textBaseline` is the caller's business (all call sites use
 * "middle"); font and textAlign are owned by this function. `pass` comes from
 * paintText.
 */
export function drawStyledLine(
  ctx: CanvasRenderingContext2D,
  line: string,
  style: TextStyle,
  anchorX: number,
  y: number,
  pass: PaintPass = "fill",
): void {
  const mainFont = cssFontShorthand(style)
  const layout = styledRunLayout(ctx, line, style)

  if (!layout) {
    ctx.font = mainFont
    ctx.textAlign = style.align
    paintGlyphs(ctx, line, anchorX, y, pass, false)
    return
  }

  // ctx.textAlign can't align a sequence of differently-fonted runs, so we
  // resolve the anchor ourselves and lay the runs out left-to-right.
  const prevAlign = ctx.textAlign
  const emojiFont = emojiFontShorthand(style)
  const emojiDy = emojiBaselineOffset(style)
  const startX = alignStartX(style, anchorX, layout.total)
  ctx.textAlign = "left"
  for (let i = 0; i < layout.runs.length; i++) {
    const isEmoji = layout.runs[i].emoji
    ctx.font = isEmoji ? emojiFont : mainFont
    paintGlyphs(
      ctx,
      layout.runs[i].text,
      startX + layout.offsets[i],
      isEmoji ? y + emojiDy : y,
      pass,
      isEmoji,
    )
  }
  ctx.font = mainFont
  ctx.textAlign = prevAlign
}

export function measureText(
  ctx: CanvasRenderingContext2D,
  text: string,
  style: TextStyle,
): LineMetrics {
  ctx.font = cssFontShorthand(style)
  const lines = text.length === 0 ? [""] : text.split("\n")
  let maxWidth = 0
  let maxInk = 0
  for (const line of lines) {
    const m = measureStyledLine(ctx, line, style)
    if (m.width > maxWidth) maxWidth = m.width
    // Italics, wide left-bearings (e.g. Dela Gothic) and decorative fonts can
    // paint glyphs outside the advance box. actualBoundingBox{Left,Right} are
    // measured from the alignment point (start = origin), so their sum is the
    // total ink extent regardless of advance.
    const ink = m.inkLeft + m.inkRight
    if (ink > maxInk) maxInk = ink
  }
  const lineHeightPx = stylePx(style) * styleLineHeight(style)
  const height = lines.length * lineHeightPx
  return {
    lines,
    width: maxWidth,
    inkWidth: Math.max(maxWidth, maxInk),
    height,
    lineHeightPx,
  }
}

/**
 * Gap between the text and the canvas edge when a background color is on.
 * User-chosen fixed value: the padding used to scale with font size, which
 * pushed the text far away from the bg edges at large sizes. It deliberately
 * ignores basePadding — the whole point is that the bg gap stays small even
 * where the transparent-mode base padding is much larger (48 on desktop).
 */
const BG_PADDING = 16

/**
 * Canvas-edge padding around the text. Transparent stays on the caller's base
 * padding; with a background on, the visible frame is the bg itself, so the
 * text only needs a small constant gap from its edge. An outline grows with the
 * font, so at large sizes it needs more than the base or it would be cut off.
 */
export function canvasPadding(style: TextStyle, basePadding: number): number {
  const { bg, outline } = resolveColors(style)
  if (outline) {
    return Math.max(basePadding, stylePx(style) * OUTLINE_REACH_EM + OUTLINE_GAP)
  }
  return bg ? BG_PADDING : basePadding
}

/**
 * Same as measureText but wraps each newline-separated segment so that no
 * line exceeds maxWidth (matches the textarea's break-word behavior so the
 * canvas and the textarea render the same line breaks).
 */
export function measureTextWrapped(
  ctx: CanvasRenderingContext2D,
  text: string,
  style: TextStyle,
  maxWidth: number,
): LineMetrics {
  ctx.font = cssFontShorthand(style)
  const segments = text.length === 0 ? [""] : text.split("\n")
  const lines: string[] = []
  for (const seg of segments) {
    if (seg.length === 0) {
      lines.push("")
      continue
    }
    let current = ""
    // Grapheme-wise, not code-point-wise: breaking inside a ZWJ family, a flag,
    // a keycap or a bopomofo IVS pair would render two broken halves.
    for (const ch of segmentGraphemes(seg)) {
      const candidate = current + ch
      if (
        measureStyledLine(ctx, candidate, style).width <= maxWidth ||
        current === ""
      ) {
        current = candidate
      } else {
        lines.push(current)
        current = ch
      }
    }
    if (current !== "") lines.push(current)
  }
  let widest = 0
  let widestInk = 0
  for (const line of lines) {
    const m = measureStyledLine(ctx, line, style)
    if (m.width > widest) widest = m.width
    const ink = m.inkLeft + m.inkRight
    if (ink > widestInk) widestInk = ink
  }
  const lineHeightPx = stylePx(style) * styleLineHeight(style)
  const height = lines.length * lineHeightPx
  return {
    lines,
    width: widest,
    inkWidth: Math.max(widest, widestInk),
    height,
    lineHeightPx,
  }
}

/**
 * Lays out characters along a circular arc. `curveT` is in [-1, 1]:
 *   curveT > 0 → smile arc (circle center below the text — text curves down)
 *   curveT = 0 → straight (caller should skip the curve path entirely)
 *   curveT < 0 → frown arc (circle center above the text — text curves up)
 * |curveT| controls how much of the full circle the text wraps (1 = full).
 *
 * Returns the bbox of the laid-out text plus a `draw` closure that paints
 * each glyph onto the caller's ctx, translated into the supplied canvas frame.
 *
 * Short-text edge case: when the user has only typed a few characters and
 * |curveT| is high, the natural radius `totalAdvance / arcAngle` collapses to
 * a tiny circle. We floor the radius at ~1.2 × font size so the circle stays
 * readable, and let the text occupy only the portion of the arc it earns
 * (the remainder shows as a gap) instead of forcibly repeating the string.
 */
export type CurvedLayout = {
  width: number
  height: number
  draw: (
    ctx: CanvasRenderingContext2D,
    originX: number,
    originY: number,
    pass?: PaintPass,
  ) => void
}

export function layoutCurvedText(
  measureCtx: CanvasRenderingContext2D,
  text: string,
  style: TextStyle,
  curveT: number,
): CurvedLayout {
  const mainFont = cssFontShorthand(style)
  measureCtx.font = mainFont
  const prevAlign = measureCtx.textAlign
  const prevBaseline = measureCtx.textBaseline
  measureCtx.textAlign = "center"
  measureCtx.textBaseline = "middle"

  // Treat the whole string as one ring; newlines become spaces.
  const flat = text.replace(/\n+/g, " ")
  // Grapheme clusters, not code points — otherwise a ZWJ emoji or a bopomofo
  // IVS sequence gets torn into separate glyphs spread around the arc.
  const chars = segmentGraphemes(flat)
  const safeChars = chars.length > 0 ? chars : [" "]
  // "system" keeps every glyph on the main font, so we never even classify —
  // unless there's an outline, which emoji of any font need drawn differently.
  const emojiFont =
    style.emojiFamily === "system" ? null : emojiFontShorthand(style)
  const emojiDy = emojiFont ? emojiBaselineOffset(style) : 0
  const classify = emojiFont !== null || outlineRadius(style) > 0
  const emojis = safeChars.map((c) => classify && isEmojiGrapheme(c))
  const fonts = emojis.map((emoji) => (emoji && emojiFont) || mainFont)
  // Only touch ctx.font when the run actually changes; single-font text keeps
  // the original one-assignment behaviour.
  let measuringFont = mainFont
  const widths = safeChars.map((c, i) => {
    if (fonts[i] !== measuringFont) {
      measureCtx.font = fonts[i]
      measuringFont = fonts[i]
    }
    return Math.max(measureCtx.measureText(c).width, 1)
  })
  const totalAdvance = widths.reduce((a, b) => a + b, 0)

  // Split sign + magnitude so the geometry stays one branch and we flip at
  // draw time. sign=+1 → smile (center below), sign=-1 → frown (center above).
  const sign: 1 | -1 = curveT >= 0 ? 1 : -1
  const t = Math.max(0.0001, Math.min(1, Math.abs(curveT)))
  const fontPx = stylePx(style)
  const charH = fontPx * styleLineHeight(style)

  // Map the slider to arc-length on a minimum-sized circle. This is the edge
  // case: if `totalAdvance / arcAngle` would shrink the circle below readable
  // size, freeze the radius and just use less of the arc.
  const minRadius = Math.max(fontPx * 1.2, charH * 0.9)
  const rawAngle = 2 * Math.PI * t
  let radius = totalAdvance / rawAngle
  let arcAngle = rawAngle
  if (radius < minRadius) {
    radius = minRadius
    arcAngle = totalAdvance / radius
  }

  // Per-char angular positions, centered so the arc midpoint sits at the
  // smile/frown apex.
  const positions: {
    ch: string
    angle: number
    width: number
    font: string
    emoji: boolean
  }[] = []
  let cursor = 0
  for (let i = 0; i < safeChars.length; i++) {
    const center = cursor + widths[i] / 2
    const angle = center / radius - arcAngle / 2
    positions.push({
      ch: safeChars[i],
      angle,
      width: widths[i],
      font: fonts[i],
      emoji: emojis[i],
    })
    cursor += widths[i]
  }

  // Bbox of the arc: sample endpoints + apex, expand for char body. For frown
  // we mirror y so the apex is at the bottom of the bbox instead of the top.
  const half = arcAngle / 2
  const inkPoints: { x: number; y: number }[] = []
  for (const a of [-half, 0, half]) {
    inkPoints.push({ x: radius * Math.sin(a), y: -sign * radius * Math.cos(a) })
  }
  for (const a of [-Math.PI, -Math.PI / 2, Math.PI / 2, Math.PI]) {
    if (a >= -half && a <= half) {
      inkPoints.push({ x: radius * Math.sin(a), y: -sign * radius * Math.cos(a) })
    }
  }
  let xMin = Infinity
  let xMax = -Infinity
  let yMin = Infinity
  let yMax = -Infinity
  const halfBody = Math.max(charH, ...widths) / 2
  for (const p of inkPoints) {
    if (p.x - halfBody < xMin) xMin = p.x - halfBody
    if (p.x + halfBody > xMax) xMax = p.x + halfBody
    if (p.y - halfBody < yMin) yMin = p.y - halfBody
    if (p.y + halfBody > yMax) yMax = p.y + halfBody
  }

  const width = Math.ceil(xMax - xMin)
  const height = Math.ceil(yMax - yMin)
  const centerX = -xMin
  const centerY = -yMin

  measureCtx.textAlign = prevAlign
  measureCtx.textBaseline = prevBaseline

  const draw = (
    ctx: CanvasRenderingContext2D,
    originX: number,
    originY: number,
    pass: PaintPass = "fill",
  ) => {
    ctx.font = mainFont
    ctx.textBaseline = "middle"
    ctx.textAlign = "center"
    let drawingFont = mainFont
    for (const { ch, angle, font, emoji } of positions) {
      if (font !== drawingFont) {
        ctx.font = font
        drawingFont = font
      }
      ctx.save()
      ctx.translate(originX + centerX, originY + centerY)
      // For frown we rotate the opposite way and walk *down* by the radius;
      // this places chars on the bottom arc with their baselines tangent to
      // the circle, while keeping the glyphs themselves right-side-up.
      ctx.rotate(sign * angle)
      ctx.translate(0, -sign * radius)
      // The frame is rotated with the glyph, so +y is "lower relative to this
      // character" on both the smile and the frown arc.
      paintGlyphs(ctx, ch, 0, font === emojiFont ? emojiDy : 0, pass, emoji)
      ctx.restore()
    }
  }

  return { width, height, draw }
}

export function cssFontShorthand(style: TextStyle): string {
  const family = getFamily(style.family)
  const key = resolveVariant(family, style.bold, style.italic)
  return `${stylePx(style)}px "${fontCssFamily(style.family, key)}"`
}

/**
 * Font shorthand for emoji runs: the chosen emoji family FIRST so it wins over
 * any monochrome emoji glyphs the main font happens to ship, with the main font
 * kept as fallback for anything the emoji font can't cover.
 *
 * With emojiFamily === "system" there is no emoji font, so this degrades to the
 * main shorthand — callers on the fast path never reach here anyway.
 */
export function emojiFontShorthand(style: TextStyle): string {
  if (style.emojiFamily === "system") return cssFontShorthand(style)
  const family = getFamily(style.family)
  const key = resolveVariant(family, style.bold, style.italic)
  const main = fontCssFamily(style.family, key)
  // sizeAdjust compensates fonts whose glyphs are drawn smaller than the rest
  // at the same px. Fonts without a correction multiply by exactly 1, so the
  // shorthand string is unchanged for them.
  const px = stylePx(style) * (emojiFontMetrics(style.emojiFamily)?.sizeAdjust ?? 1)
  return `${px}px "${emojiCssFamily(style.emojiFamily)}", "${main}"`
}

/**
 * Vertical nudge (in px) for emoji runs, counteracting emoji fonts whose own
 * ascent/descent place textBaseline "middle" off the text's centre line.
 * 0 for "system" and for any font without a metric correction.
 */
export function emojiBaselineOffset(style: TextStyle): number {
  const m = emojiFontMetrics(style.emojiFamily)
  return m ? m.baselineShift * stylePx(style) : 0
}

export type TextColors = {
  fg: string
  bg: string | null
  /** Drawn around every glyph. Null in the modes without an outline. */
  outline: string | null
}

export function resolveColors(style: TextStyle): TextColors {
  const { color, bgMode } = style
  switch (bgMode) {
    case "transparent":
      return { fg: color, bg: null, outline: null }
    case "complement-bg":
      return { fg: color, bg: complementColor(color), outline: null }
    case "complement-text":
      return { fg: complementColor(color), bg: color, outline: null }
    case "complement-outline":
      return { fg: color, bg: null, outline: complementColor(color) }
    case "complement-text-outline":
      return { fg: complementColor(color), bg: null, outline: color }
  }
}

/**
 * The color that touches whatever is behind the text: the outline if there is
 * one, else the chosen color. Preview backdrops have to contrast with this.
 */
export function edgeColor(style: TextStyle): string {
  return resolveColors(style).outline ?? style.color
}

/** Outline thickness outside the glyph, in em so the look survives resizing. */
const OUTLINE_EM = 0.116
const SHADOW_OFFSET_EM = 0.045
const SHADOW_BLUR_EM = 0.05
const SHADOW_COLOR = "rgba(0, 0, 0, 0.45)"

/** How far the outline and its shadow reach past the glyphs. */
const OUTLINE_REACH_EM = OUTLINE_EM + SHADOW_OFFSET_EM + SHADOW_BLUR_EM
/** Breathing room between that and the canvas edge, in px. */
const OUTLINE_GAP = 8

/** Outline thickness in px, or 0 when the style has no outline. */
export function outlineRadius(style: TextStyle): number {
  return resolveColors(style).outline ? stylePx(style) * OUTLINE_EM : 0
}

/** Which half of the text a paintText callback is being asked to draw. */
export type PaintPass = "outline" | "fill"

/**
 * Paints text in the style's colors, outline included. `draw` lays the text out
 * on the ctx it is given and hands `pass` on to drawStyledLine / layout.draw.
 *
 * It runs once per pass because every outline has to be down before the first
 * fill: an outline reaches into the neighbouring glyphs and would paint over
 * the ones already finished.
 */
export function paintText(
  ctx: CanvasRenderingContext2D,
  style: TextStyle,
  draw: (ctx: CanvasRenderingContext2D, pass: PaintPass) => void,
  { shadow = true }: { shadow?: boolean } = {},
): void {
  const { fg, outline } = resolveColors(style)
  if (!outline) {
    ctx.fillStyle = fg
    draw(ctx, "fill")
    return
  }

  const r = outlineRadius(style)
  const paint = (target: CanvasRenderingContext2D) => {
    target.save()
    target.strokeStyle = outline
    target.lineWidth = r * 2
    target.lineJoin = "round"
    target.lineCap = "round"
    // Stroking a closed contour leaves a hole wherever a counter is narrower
    // than the outline (the 口 in 記, mostly in rounded fonts). Cut into short
    // dashes it covers the same area, but as solid capsules with no inside.
    target.setLineDash([r, 0.001])
    draw(target, "outline")
    target.restore()
    target.fillStyle = fg
    draw(target, "fill")
  }

  // Opacity and shadow belong to the finished text as a whole. Applied stroke
  // by stroke, the outline would shine through the letters and every glyph
  // would cast a shadow on the one before it.
  const layer =
    shadow || ctx.globalAlpha < 1
      ? scratchContext("layer", ctx.canvas.width, ctx.canvas.height)
      : null
  if (!layer) {
    paint(ctx)
    return
  }
  const m = ctx.getTransform()
  layer.setTransform(m)
  layer.textBaseline = ctx.textBaseline
  paint(layer)
  ctx.save()
  ctx.resetTransform()
  if (shadow) {
    // Canvas shadows ignore the transform, so they are scaled by hand.
    const em = stylePx(style) * Math.hypot(m.a, m.b)
    ctx.shadowColor = SHADOW_COLOR
    ctx.shadowOffsetY = em * SHADOW_OFFSET_EM
    ctx.shadowBlur = em * SHADOW_BLUR_EM
  }
  ctx.drawImage(layer.canvas, 0, 0)
  ctx.restore()
}

function paintGlyphs(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  pass: PaintPass,
  emoji: boolean,
): void {
  if (pass === "fill") ctx.fillText(text, x, y)
  else if (emoji) outlineEmoji(ctx, text, x, y)
  else ctx.strokeText(text, x, y)
}

/**
 * Evenly spaced points on a circle. Drawing a shape at each of them grows it by
 * the radius in every direction; smaller rings on top close the gap that leaves
 * around details thinner than the outline.
 */
function ring(radius: number, count: number): { dx: number; dy: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2
    return { dx: radius * Math.cos(angle), dy: radius * Math.sin(angle) }
  })
}

const TEXT_SHADOW_OFFSETS = [
  // Dense, or strokes that taper to a point get an outline like a comb.
  ...ring(OUTLINE_EM, 64),
  ...ring((OUTLINE_EM * 2) / 3, 16),
  ...ring(OUTLINE_EM / 3, 8),
]

/**
 * The outline for text in the DOM, as a CSS text-shadow. The obvious
 * -webkit-text-stroke skips emoji and gets spiky corners in Chrome.
 */
export function outlineTextShadow(color: string): string {
  return TEXT_SHADOW_OFFSETS.map(
    ({ dx, dy }) => `${dx.toFixed(4)}em ${dy.toFixed(4)}em ${color}`,
  ).join()
}

/**
 * Finished emoji outlines, oldest first. They only depend on the text and the
 * style, while previews redraw on every keystroke and animation frame — and
 * decoding a color emoji that often is what makes an animation stutter.
 */
const emojiOutlines = new Map<string, HTMLCanvasElement>()
const MAX_EMOJI_OUTLINES = 12

/**
 * Outlines color emoji, which strokeText ignores: they are pictures, not paths.
 * Color and width come from the stroke state paintText set up.
 */
function outlineEmoji(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
): void {
  const r = ctx.lineWidth / 2
  const m = ctx.getTransform()
  // At least the resolution it will be shown at, in steps of √2 so that the
  // pulse animation, which rescales on every frame, can keep using the same one.
  const steps = Math.ceil(Math.log2(Math.hypot(m.a, m.b)) * 2 - 1e-6)
  const scale = 2 ** (steps / 2)
  // Twice the radius: some emoji fonts paint slightly outside their ink box.
  const box = ctx.measureText(text)
  const left = box.actualBoundingBoxLeft + r * 2
  const top = box.actualBoundingBoxAscent + r * 2
  const w = Math.ceil((left + box.actualBoundingBoxRight + r * 2) * scale)
  const h = Math.ceil((top + box.actualBoundingBoxDescent + r * 2) * scale)
  if (!(w > 0 && h > 0)) return

  // w and h are in the key for the sake of webfonts: ctx.font reads the same
  // before and after one has loaded, but the glyph and its box do not.
  const key = [text, ctx.font, ctx.strokeStyle, scale, w, h].join("|")
  let outline = emojiOutlines.get(key)
  if (!outline) {
    const glyph = scratchContext("emoji", w, h)
    if (!glyph) return
    glyph.scale(scale, scale)
    glyph.font = ctx.font
    glyph.textAlign = ctx.textAlign
    glyph.textBaseline = ctx.textBaseline
    glyph.fillText(text, left, top)
    // Squares the alpha. Some artwork has specks too faint to see (Apple's 😂),
    // which would otherwise add up to visible rings.
    glyph.resetTransform()
    glyph.globalCompositeOperation = "destination-in"
    glyph.drawImage(glyph.canvas, 0, 0)
    outline = document.createElement("canvas")
    outline.width = w
    outline.height = h
    growSilhouette(glyph.canvas, r * scale, ctx.strokeStyle, outline)
    for (const oldest of emojiOutlines.keys()) {
      if (emojiOutlines.size < MAX_EMOJI_OUTLINES) break
      emojiOutlines.delete(oldest)
    }
    emojiOutlines.set(key, outline)
  }
  ctx.drawImage(outline, x - left, y - top, w / scale, h / scale)
}

/** Paints `source`'s silhouette, grown by `radius` px and in one flat color. */
function growSilhouette(
  source: HTMLCanvasElement,
  radius: number,
  color: CanvasRenderingContext2D["fillStyle"],
  target: HTMLCanvasElement,
): void {
  const { width, height } = source
  const thick = scratchContext("thickEmoji", width, height)
  const grown = target.getContext("2d")
  if (!thick || !grown) return

  // Two steps. One big ring would need far more points to keep hair-thin tips
  // (the sparkles in ✨) from coming out as a comb, so thicken them a bit first.
  for (const { dx, dy } of [...ring(radius * 0.15, 12), ...ring(0, 1)]) {
    thick.drawImage(source, dx, dy)
  }
  for (const { dx, dy } of [
    ...ring(radius * 0.85, 48),
    ...ring(radius * 0.55, 16),
    ...ring(radius * 0.27, 8),
    ...ring(0, 1),
  ]) {
    grown.drawImage(thick.canvas, dx, dy)
  }
  grown.globalCompositeOperation = "source-in"
  grown.fillStyle = color
  grown.fillRect(0, 0, width, height)
}

const scratch = new Map<string, HTMLCanvasElement>()

/**
 * A cleared offscreen context, reused per `name`: previews redraw on every
 * keystroke and animation frame, too often to allocate a canvas each time.
 */
function scratchContext(
  name: string,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  let canvas = scratch.get(name)
  if (!canvas) {
    canvas = document.createElement("canvas")
    scratch.set(name, canvas)
  }
  // Assigning the size also clears the canvas and resets its context.
  canvas.width = width
  canvas.height = height
  return canvas.getContext("2d")
}

/**
 * Draws a single text layer in image-mode coordinates (origin top-left of canvas).
 * Background (if any) is drawn as a padded rectangle behind the text bounding box.
 */
export function drawLayer(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  dpr: number,
): void {
  const { style, text, x, y, rotation } = layer
  const metrics = measureText(ctx, text, style)
  const { bg } = resolveColors(style)

  ctx.save()
  ctx.translate(x * dpr, y * dpr)
  if (rotation) ctx.rotate((rotation * Math.PI) / 180)
  ctx.scale(dpr, dpr)

  if (bg) {
    const pad = stylePx(style) * 0.2
    const bw = Math.max(metrics.width, 12) + pad * 2
    const bh = Math.max(metrics.height, stylePx(style)) + pad * 2
    const radius = pad * 0.6
    ctx.fillStyle = bg
    roundRect(ctx, -bw / 2, -bh / 2, bw, bh, radius)
    ctx.fill()
  }

  // Colors are owned by paintText; font + textAlign by drawStyledLine (they
  // vary per emoji run).
  ctx.textBaseline = "middle"

  const totalHeight = metrics.height
  const anchorX =
    style.align === "left"
      ? -metrics.width / 2
      : style.align === "right"
        ? metrics.width / 2
        : 0

  paintText(ctx, style, (c, pass) => {
    let cursorY = -totalHeight / 2 + metrics.lineHeightPx / 2
    for (const line of metrics.lines) {
      drawStyledLine(c, line, style, anchorX, cursorY, pass)
      cursorY += metrics.lineHeightPx
    }
  })

  ctx.restore()
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

export function layerBoundingBox(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
): { x: number; y: number; w: number; h: number } {
  const m = measureText(ctx, layer.text, layer.style)
  const pad = layer.style.bgMode === "transparent" ? 0 : stylePx(layer.style) * 0.2
  const w = Math.max(m.width, 12) + pad * 2
  const h = Math.max(m.height, stylePx(layer.style)) + pad * 2
  return { x: layer.x - w / 2, y: layer.y - h / 2, w, h }
}

export function pointInLayer(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  px: number,
  py: number,
): boolean {
  const b = layerBoundingBox(ctx, layer)
  const pad = 8
  return (
    px >= b.x - pad &&
    px <= b.x + b.w + pad &&
    py >= b.y - pad &&
    py <= b.y + b.h + pad
  )
}
