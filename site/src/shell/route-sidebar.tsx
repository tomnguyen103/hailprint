import { useEffect, useRef } from "preact/hooks";
import { AREAS, AREA_LABELS, type Area, href } from "../router";
import { useSidebar } from "../state/sidebar";
import { AREA_ICONS, CloseIcon, GlyphIcon } from "./icons";
import { Link } from "./link";
import { useModalFocusTrap } from "./modal-focus";
import { SidebarToggle } from "./sidebar-toggle";

interface Props {
  active: Area | null;
  isDesktop?: boolean;
  mobileOpen: boolean;
  onToggleMobile?: () => void;
  onCloseMobile: () => void;
}

/** Persistent collapsible left route sidebar (256px / 56px desktop, 288px modal drawer below 768px). Its 56px header holds the desktop hamburger and the brand link. */
export function RouteSidebar({ active, isDesktop, mobileOpen, onToggleMobile, onCloseMobile }: Props) {
  const { expanded, toggle } = useSidebar();
  const asideRef = useRef<HTMLElement>(null);
  const desktop =
    isDesktop ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 768px)").matches
      : true);
  const isMobileModal = mobileOpen && !desktop;

  useModalFocusTrap(isMobileModal, asideRef);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        if (desktop) toggle();
        else if (onToggleMobile) onToggleMobile();
        else toggle();
      } else if (isMobileModal && event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        onCloseMobile();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [desktop, isMobileModal, onCloseMobile, onToggleMobile, toggle]);

  return (
    <>
      {isMobileModal ? (
        <div class="route-sidebar-backdrop" aria-hidden="true" onMouseDown={onCloseMobile} />
      ) : null}
      <aside
        id="route-sidebar"
        ref={asideRef}
        class="route-sidebar"
        role={isMobileModal ? "dialog" : undefined}
        aria-modal={isMobileModal ? "true" : undefined}
        aria-label={isMobileModal ? "Site menu" : undefined}
        tabIndex={isMobileModal ? -1 : undefined}
        data-collapsed={!expanded}
        data-mobile-open={isMobileModal}
      >
        <div class="route-sidebar-header">
          {desktop ? (
            <SidebarToggle
              expanded={expanded}
              label={expanded ? "Collapse sidebar" : "Expand sidebar"}
              onToggle={toggle}
            />
          ) : null}
          <Link href="/" class="wordmark" onClick={isMobileModal ? onCloseMobile : undefined}>
            <GlyphIcon size={20} />
            <span>Hailprint</span>
          </Link>
          {isMobileModal ? (
            <button
              type="button"
              class="icon-button drawer-close"
              aria-label="Close navigation"
              title="Close navigation"
              onClick={onCloseMobile}
            >
              <CloseIcon size={20} />
            </button>
          ) : null}
        </div>
        <nav class="route-nav" aria-label="Primary">
          {AREAS.map((area) => {
            const Icon = AREA_ICONS[area];
            const label = AREA_LABELS[area];
            const isCurrent = active === area;
            return (
              <Link
                key={area}
                href={href({ area })}
                class="route-link"
                aria-current={isCurrent ? "page" : undefined}
                aria-label={label}
                title={expanded ? undefined : label}
                onClick={() => {
                  if (isMobileModal) onCloseMobile();
                }}
              >
                <Icon size={20} />
                <span class="route-link-text">{label}</span>
              </Link>
            );
          })}
        </nav>
      </aside>
    </>
  );
}
