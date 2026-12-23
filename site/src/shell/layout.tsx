import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { Storm } from "../data/types";
import type { Area } from "../router";
import { useMedia } from "../state/media";
import { useSidebar } from "../state/sidebar";
import { Footer } from "./footer";
import { RouteSidebar } from "./route-sidebar";
import { TopBar } from "./top-bar";

/** Corporate Standard v1 shell: skip link, full-height collapsible route sidebar (header holds the hamburger and brand), 56px top bar, main with footer inside. */
export function Layout({
  active,
  routePath,
  storms,
  children,
}: {
  active: Area | null;
  routePath: string;
  storms?: readonly Storm[];
  children: ComponentChildren;
}) {
  const { expanded } = useSidebar();
  const isDesktop = useMedia("(min-width: 768px)", true);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    if (isDesktop) setMobileNavOpen(false);
  }, [isDesktop]);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [active, routePath]);

  const onToggleMobile = useCallback(() => {
    setMobileNavOpen((prev) => !prev);
  }, []);

  const onCloseMobile = useCallback(() => {
    setMobileNavOpen(false);
  }, []);

  return (
    <div class="shell" data-shell data-sidebar-collapsed={!expanded}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <TopBar
        routePath={routePath}
        storms={storms}
        isDesktop={isDesktop}
        navExpanded={mobileNavOpen}
        onToggleNav={onToggleMobile}
      />
      <RouteSidebar
        active={active}
        isDesktop={isDesktop}
        mobileOpen={mobileNavOpen}
        onToggleMobile={onToggleMobile}
        onCloseMobile={onCloseMobile}
      />
      <main id="main" class="site-main">
        {children}
        <Footer />
      </main>
    </div>
  );
}
