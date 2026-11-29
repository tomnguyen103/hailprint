import { MenuIcon } from "./icons";

interface Props {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}

/** Shared hamburger toggle button for the desktop sidebar header and mobile top bar. */
export function SidebarToggle({ expanded, label, onToggle }: Props) {
  return (
    <button
      type="button"
      class="icon-button sidebar-toggle"
      aria-label={label}
      aria-expanded={expanded}
      aria-controls="route-sidebar"
      title={label}
      onClick={onToggle}
    >
      <MenuIcon size={20} />
    </button>
  );
}
