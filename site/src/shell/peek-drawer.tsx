// On-demand slide-over peek drawer for inspecting secondary row metadata and receipts.
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { Receipt } from "../data/types";
import { useMedia } from "../state/media";
import { useEscape, useModalFocusTrap } from "./modal-focus";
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

/** Render an on-demand slide-over peek drawer for secondary row details and provenance receipts. */
export function PeekDrawer({ open, title, subtitle, receipt, file = "pairs.json", onClose, children }: Props) {
  const drawerRef = useRef<HTMLElement>(null);
  const openerRef = useRef<{ focus?: () => void } | null>(null);

  // A new title is a new pick while the drawer stays open. This effect runs before the drawer takes the focus.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== drawerRef.current && !drawerRef.current?.contains?.(active)) openerRef.current = active;
  }, [open, title]);

  useEffect(() => {
    if (!open) return;
    drawerRef.current?.focus?.();
    return () => {
      openerRef.current?.focus?.();
      openerRef.current = null;
    };
  }, [open]);
  useEscape(open, onClose);

  const coversPage = useMedia(COVERS_PAGE);
  const modal = open && coversPage;
  useModalFocusTrap(modal, drawerRef);

  if (!open) return null;

  return (
    <>
      {modal ? <div class="peek-backdrop" aria-hidden="true" onClick={onClose} /> : null}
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

