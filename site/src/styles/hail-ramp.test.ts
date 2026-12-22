import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { FILL_OPACITY, oklchToHex } from "../storms/map/layers";

const css = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");
const dark = css.slice(css.indexOf(':root[data-theme="dark"]'));

const value = (block: string, name: string) => oklchToHex(new RegExp(`${name}: ([^;]+);`).exec(block)![1]!);
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

function luminance(channels: number[]): number {
  const [r, g, b] = channels.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

it("keeps every dark hail fill at 3:1 or more on the dark map, and lighter for each larger class", () => {
  const bg = rgb(value(dark, "--bg"));
  const fills = [1, 2, 3, 4, 5, 6, 7].map((i) =>
    luminance(rgb(value(dark, `--hail-${i}`)).map((c, k) => FILL_OPACITY * c + (1 - FILL_OPACITY) * bg[k]!)),
  );
  for (const fill of fills) expect((fill + 0.05) / (luminance(bg) + 0.05)).toBeGreaterThanOrEqual(3);
  expect([...fills].sort((a, b) => a - b)).toEqual(fills);
});
