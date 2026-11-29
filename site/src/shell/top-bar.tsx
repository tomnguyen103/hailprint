import type { Storm } from "../data/types";
import { Breadcrumb } from "./breadcrumb";
import { GlobalSearch } from "./global-search";
import { SidebarToggle } from "./sidebar-toggle";
import { ThemeToggle } from "./theme-toggle";

interface Props {
  routePath: string;
  storms?: readonly Storm[];
  isDesktop: boolean;
  navExpanded: boolean;
  onToggleNav: () => void;
}

/** 56 px sticky top bar: left breadcrumb (plus the hamburger below 768 px), center Ctrl+K search, right theme menu. */
export function TopBar({ routePath, storms, isDesktop, navExpanded, onToggleNav }: Props) {
  return (
    <header class="top-bar">
      <div class="top-bar-left">
        {isDesktop ? null : (
          <SidebarToggle
            expanded={navExpanded}
            label={navExpanded ? "Close navigation" : "Open navigation"}
            onToggle={onToggleNav}
          />
        )}
        <Breadcrumb routePath={routePath} storms={storms} />
      </div>
      <div class="top-bar-center">
        <GlobalSearch storms={storms} />
      </div>
      <div class="top-bar-tools">
        <ThemeToggle />
      </div>
    </header>
  );
}
