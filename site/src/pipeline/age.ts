import { ageMinutes, formatAge } from "../live/freshness";

/** The age of an ISO time as `formatAge` writes it; "unknown" for a time that does not parse. */
export function ageOf(iso: string, now: Date): string {
  const minutes = ageMinutes(iso, now);
  return minutes === null ? "unknown" : formatAge(minutes);
}
