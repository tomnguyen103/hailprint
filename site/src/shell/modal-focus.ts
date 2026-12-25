// Focus-trap helpers shared by modal drawers and dialogs. Zero CSS imports.
import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

const FOCUSABLE_SELECTOR =
  'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), summary, input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute?.("aria-hidden") === "true") return false;
  if (
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    typeof Element !== "undefined" &&
    el instanceof Element
  ) {
    const style = window.getComputedStyle(el);
    if (style?.display === "none" || style?.visibility === "hidden") return false;
  }
  return true;
}

function focusableItems(root: HTMLElement | null): HTMLElement[] {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => (el.closest?.("details:not([open])") === null || el.tagName === "SUMMARY") && isElementVisible(el),
  );
}

/** Wrap Tab and Shift+Tab inside the container while `open` is true. */
export function trapDrawerTab(event: KeyboardEvent, root: HTMLElement | null, open: boolean): void {
  if (!open || event.key !== "Tab" || !root) return;
  const items = focusableItems(root);
  if (items.length === 0) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey && (active === first || active === root || !root.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !root.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

const modalStack: RefObject<HTMLElement>[] = [];
/** Every open overlay, modal or not, in the order that it opened. */
const escapeStack: object[] = [];

/** True while a modal drawer or dialog holds the focus. */
export const modalIsOpen = (): boolean => modalStack.length > 0;

const modalListeners = new Set<() => void>();

/** `modalIsOpen` as state: the component renders again when the first modal opens and when the last one closes. */
export function useModalIsOpen(): boolean {
  const [open, setOpen] = useState(modalIsOpen);
  useEffect(() => {
    const read = () => setOpen(modalIsOpen());
    modalListeners.add(read);
    read();
    return () => void modalListeners.delete(read);
  }, []);
  return open;
}

/**
 * While `active` is true, one Escape closes this overlay only if it is the last one that opened.
 * An overlay with `under` can open from a late answer behind an open dialog, so it answers last.
 */
export function useEscape(active: boolean, onEscape: () => void, under = false): void {
  // a new callback identity must not move the overlay to the top of the stack
  const callback = useRef(onEscape);
  callback.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const entry = {};
    if (under) escapeStack.unshift(entry);
    else escapeStack.push(entry);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || escapeStack[escapeStack.length - 1] !== entry) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      event.stopPropagation?.();
      callback.current();
    };
    // capture: the overlay answers before a page listener, the route sidebar included
    document.addEventListener?.("keydown", onKey, true);
    return () => {
      escapeStack.splice(escapeStack.indexOf(entry), 1);
      document.removeEventListener?.("keydown", onKey, true);
    };
  }, [active, under]);
}

/** Move focus into `root` when `activeModal` becomes true, trap Tab at document level, and restore focus to the opener on close. */
export function useModalFocusTrap(activeModal: boolean, rootRef: RefObject<HTMLElement>): void {
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!activeModal) return;
    modalStack.push(rootRef);
    modalListeners.forEach((read) => read());
    const prev = document.activeElement;
    opener.current = prev && typeof (prev as HTMLElement).focus === "function" ? (prev as HTMLElement) : null;
    const root = rootRef.current;
    const first = focusableItems(root)[0];
    if (first) first.focus();
    else root?.focus?.();
    const onKey = (event: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== rootRef) return;
      trapDrawerTab(event, rootRef.current, true);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      const idx = modalStack.lastIndexOf(rootRef);
      const wasTop = idx === modalStack.length - 1;
      if (idx >= 0) modalStack.splice(idx, 1);
      document.removeEventListener("keydown", onKey);
      if (wasTop) opener.current?.focus?.();
      modalListeners.forEach((read) => read());
    };
  }, [activeModal, rootRef]);
}
