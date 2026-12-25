import { useLayoutEffect } from "react";

// A soft keyboard can shrink and pan the visual viewport while leaving the
// layout viewport unchanged. Anchor message dialogs to the visible rectangle.
export function useMessageViewport(dialog, enabled = true) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const node = dialog.current;
    if (!enabled || !viewport || !node) return;
    let frame;
    function update() {
      if (viewport.scale !== 1) {
        node.style.removeProperty("--message-viewport-top");
        node.style.removeProperty("--message-viewport-height");
        return;
      }
      node.style.setProperty("--message-viewport-top", `${Math.round(viewport.offsetTop)}px`);
      node.style.setProperty("--message-viewport-height", `${Math.round(viewport.height)}px`);
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    }
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      node.style.removeProperty("--message-viewport-top");
      node.style.removeProperty("--message-viewport-height");
    };
  }, [dialog, enabled]);
}
