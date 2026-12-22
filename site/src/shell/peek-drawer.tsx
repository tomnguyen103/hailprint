// On-demand slide-over peek drawer for inspecting secondary row metadata and receipts.
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Receipt } from "../data/types";
import { useModalFocusTrap } from "./modal-focus";
import { ReceiptList } from "./receipt-list";

/** Below this width the drawer covers the page, so it acts as a modal. */
const COVERS_PAGE = "(width < 768px)";

type Props = {
  open: boolean;
  title: string;
  subtitle?: string;
  receipt?: Receipt;
  file?: string;
  onClose: () => void;
  children?: ComponentChildren;
};

function useCoversPage(): boolean {
  const query = () =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(COVERS_PAGE) : null;
  const [covers, setCovers] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const media = query();
    const onChange = (event: { matches: boolean }) => setCovers(event.matches);
    media?.addEventListener?.("change", onChange);
    return () => media?.removeEventListener?.("change", onChange);
  }, []);
  return covers;
}

/** Render an on-demand slide-over peek drawer for secondary row details and provenance receipts. */
export function PeekDrawer({ open, title, subtitle, receipt, file = "pairs.json", onClose, children }: Props) {
  const drawerRef = useRef<HTMLElement>(null);
  const openerRef = useRef<{ focus?: () => void } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const active =
      typeof document !== "undefined" ? (document.activeElement as { focus?: () => void } | null) : null;
    openerRef.current = active && active !== drawerRef.current ? active : null;
    drawerRef.current?.focus?.();
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        onCloseRef.current();
      }
    };
    const hasDocEvents = typeof document !== "undefined" && typeof document.addEventListener === "function";
    if (hasDocEvents) document.addEventListener("keydown", onKey);
    return () => {
      if (hasDocEvents) document.removeEventListener("keydown", onKey);
      openerRef.current?.focus?.();
      openerRef.current = null;
    };
  }, [open]);

  const coversPage = useCoversPage();
  const modal = open && coversPage;
  useModalFocusTrap(modal, drawerRef);

  if (!open) return null;

  return (
    <>
      {modal ? <button type="button" class="peek-backdrop" aria-label={`Close ${title}`} onClick={onClose} /> : null}
      <aside
        ref={drawerRef}
        class="peek-drawer"
        role="dialog"
        aria-modal={modal ? "true" : "false"}
        aria-label={title}
        tabIndex={-1}
      >
        <div class="peek-drawer-header">
          <div>
            <h2 class="peek-drawer-title">{title}</h2>
            {subtitle ? <p class="peek-drawer-subtitle mono">{subtitle}</p> : null}
          </div>
          <button type="button" class="button button-small" onClick={onClose} aria-label="Close detail drawer">
            Close
          </button>
        </div>
        <div class="peek-drawer-body">
          {children}
          {receipt ? (
            <section class="peek-drawer-receipt">
              <h3 class="section-label">Provenance receipt</h3>
              <ReceiptList receipt={receipt} file={file} />
            </section>
          ) : null}
        </div>
      </aside>
    </>
  );
}

