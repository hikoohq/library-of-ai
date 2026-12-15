import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DraftPreview {
  title: string;
  meta: string;
}

export interface PendingFlip extends DraftPreview {
  id: string;
  from: FlipRect;
}

export interface ActiveFlipGhost extends DraftPreview {
  from: FlipRect;
  to: FlipRect;
}

export function isReducedMotionActive(): boolean {
  if (typeof document === "undefined") return true;
  if (document.documentElement.dataset.spReducedMotion === "true") return true;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export function shouldIgnoreFormEsc(event: ReactKeyboardEvent | KeyboardEvent): boolean {
  if (event.key !== "Escape") return true;
  if (event.defaultPrevented) return true;
  const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
  if (nativeEvent.isComposing || (nativeEvent as KeyboardEvent).keyCode === 229) return true;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target?.closest('[aria-expanded="true"], [role="combobox"][aria-expanded="true"]')) return true;
  if (typeof document !== "undefined" && document.querySelector('.sp-popover, [role="listbox"], [role="dialog"]')) {
    return true;
  }
  return false;
}

export function measureCardTargetRect(wrap: HTMLElement | null, id: string): FlipRect | null {
  if (!wrap) return null;
  const cells = wrap.querySelectorAll<HTMLElement>(".paper-cardlist-cell[data-card-key]");
  let cardEl: HTMLElement | null = null;
  for (const cell of cells) {
    if (cell.dataset.cardKey === id) {
      cardEl = cell;
      break;
    }
  }
  if (!cardEl) return null;
  const panel = wrap.closest<HTMLElement>(".sld-list-panel") ?? wrap;
  if (panel.getAttribute("aria-hidden") === "true") return null;
  const panelRect = panel.getBoundingClientRect();
  const targetRect = cardEl.getBoundingClientRect();
  const visible =
    targetRect.width > 0 &&
    targetRect.height > 0 &&
    panelRect.width > 0 &&
    panelRect.height > 0 &&
    targetRect.bottom > panelRect.top &&
    targetRect.top < panelRect.bottom &&
    targetRect.right > panelRect.left &&
    targetRect.left < panelRect.right;
  if (!visible) return null;
  return {
    left: targetRect.left,
    top: targetRect.top,
    width: targetRect.width,
    height: targetRect.height,
  };
}
