// The committed golden tables of `publish.rescore` and `score.pool`; site/scripts/pool_golden.py writes them.
import { expect } from "vitest";
import type { Pairs, TableRow } from "../data/types";
import type { PooledRow } from "../pool";
import text from "./pairs-golden.json?raw";

interface Golden {
  docs: Pairs[];
  radii: Record<string, { storms: TableRow[][]; pooled: PooledRow[] }>;
}

export const golden = JSON.parse(text) as Golden;

/** Each field of each wanted row: a fraction within 1e-9, any other value exactly. */
export function expectRows<T extends TableRow>(rows: readonly T[], want: readonly T[], at: string): void {
  expect(rows, at).toHaveLength(want.length);
  want.forEach((wantRow, i) => {
    for (const [key, value] of Object.entries(wantRow)) {
      const got = rows[i]![key as keyof T];
      const where = `${at}, ${wantRow.threshold_mm} mm ${key}`;
      if (typeof value === "number" && !Number.isInteger(value)) expect(got, where).toBeCloseTo(value, 9);
      else expect(got, where).toBe(value);
    }
  });
}
