import { useEffect, useRef, useState } from "react"

/**
 * Height the visible area has to lose before we call it a keyboard. The URL bar
 * comes and goes in ~60px steps; even a landscape phone keyboard takes ~150px.
 */
const MIN_KEYBOARD_PX = 120

/**
 * How long the keyboard has to stay gone to count as dismissed. Switching input
 * methods drops one keyboard before it raises the next.
 */
const DISMISS_DELAY_MS = 500

export type KeyboardLayout = {
  /** How far the browser panned the page to reveal the caret. Shift the editor
   * down by this much to keep it in the visible area. Always 0 when not editing. */
  panY: number
  /** Gap from the bottom of the (shifted) editor up to the keyboard's top edge. */
  keyboardOffset: number
}

/**
 * Follows the on-screen keyboard through visualViewport: where the editor has to
 * sit to stay visible, plus `onDismiss` for when the user puts the keyboard away
 * without the field losing focus (Android's back button fires no blur).
 *
 * A dismissal is only believed once the keyboard has really been up during this
 * editing session. The same events also fire before it starts to open, for every
 * step of its opening animation, when the URL bar resizes the page and when the
 * browser pans to the caret. Mistaking one of those for a dismissal blurs the
 * field, which slams shut the keyboard the user just asked for.
 */
export function useOnScreenKeyboard(
  editing: boolean,
  onDismiss: () => void,
): KeyboardLayout {
  const [layout, setLayout] = useState<KeyboardLayout>({
    panY: 0,
    keyboardOffset: 0,
  })
  const dismissRef = useRef(onDismiss)
  useEffect(() => {
    dismissRef.current = onDismiss
  }, [onDismiss])

  // Tallest the visible area has been at this width, i.e. without a keyboard.
  // Comparing against innerHeight alone isn't enough: in-app webviews and some
  // Android browsers shrink innerHeight together with the visual viewport.
  const tallest = useRef({ width: 0, height: 0 })

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    let wasUp = false
    let goneTimer: number | undefined

    const updateLayout = () => {
      const panY = editing ? Math.max(0, vv.offsetTop) : 0
      const covered = window.innerHeight - vv.offsetTop - vv.height
      const keyboardOffset = Math.max(0, covered) + panY
      setLayout((prev) =>
        prev.panY === panY && prev.keyboardOffset === keyboardOffset
          ? prev
          : { panY, keyboardOffset },
      )
    }

    const isKeyboardUp = () => {
      const visible = vv.height * vv.scale
      if (window.innerWidth !== tallest.current.width) {
        // Rotated: heights from the other orientation mean nothing here.
        tallest.current = { width: window.innerWidth, height: 0 }
        wasUp = false
      }
      tallest.current.height = Math.max(
        tallest.current.height,
        window.innerHeight,
        visible,
      )
      return tallest.current.height - visible > MIN_KEYBOARD_PX
    }

    const onChange = () => {
      updateLayout()
      const up = isKeyboardUp()
      if (!editing) return
      if (up || !wasUp) {
        wasUp = up
        window.clearTimeout(goneTimer)
        goneTimer = undefined
      } else if (goneTimer === undefined) {
        goneTimer = window.setTimeout(
          () => dismissRef.current(),
          DISMISS_DELAY_MS,
        )
      }
    }

    updateLayout()
    isKeyboardUp() // records the resting height before any keyboard shows up
    vv.addEventListener("resize", onChange)
    vv.addEventListener("scroll", onChange)
    return () => {
      window.clearTimeout(goneTimer)
      vv.removeEventListener("resize", onChange)
      vv.removeEventListener("scroll", onChange)
    }
  }, [editing])

  return layout
}
