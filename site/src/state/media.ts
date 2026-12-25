import { useEffect, useState } from "preact/hooks";

/** A phone viewport, as the style sheets state it. */
export const PHONE = "(width < 768px)";

/** Whether the media query matches, kept current; `fallback` answers where the page has no `matchMedia`. */
export function useMedia(query: string, fallback = false): boolean {
  const read = () =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
  const [matches, setMatches] = useState(() => read()?.matches ?? fallback);
  useEffect(() => {
    const media = read();
    if (media === null) return;
    setMatches(media.matches);
    const onChange = (event: { matches: boolean }) => setMatches(event.matches);
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, [query]);
  return matches;
}
