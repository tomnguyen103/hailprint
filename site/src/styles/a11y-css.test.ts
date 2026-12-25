import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
const shell = read("./shell.css");
const tryCss = read("./try.css");

/** The text of every `@media (width < 768px)` block. */
const phone = (css: string) => [...css.matchAll(/@media \(width < 768px\) \{([\s\S]*?)\r?\n\}/g)].map((m) => m[1]).join("\n");

/** The declarations of each rule whose selector list holds `selector`. */
function rules(css: string, selector: string): string {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1]!.split(/,(?![^(]*\))/).some((part) => part.trim() === selector))
    .map((m) => m[2]!)
    .join("\n");
}

describe("theme menu layer (U-06)", () => {
  it("raises the top bar over the peek drawer while the theme menu is open", () => {
    const bar = Number(/z-index:\s*(\d+)/.exec(rules(shell, ".top-bar:has(.theme-menu)"))?.[1]);
    const drawer = Number(/z-index:\s*(\d+)/.exec(rules(shell, ".peek-drawer"))?.[1]);
    expect(bar).toBeGreaterThan(drawer);
  });
});

describe("phone targets and text size (U-14)", () => {
  it("gives the search field and each theme item 44 px", () => {
    expect(rules(phone(shell), ".search-input")).toMatch(/\bheight:\s*44px/);
    expect(rules(phone(shell), ".theme-menu-item")).toMatch(/min-height:\s*44px/);
  });

  it("sets 16 px text on each text field and select, so iOS does not zoom on focus", () => {
    expect(rules(phone(shell), ".search-input")).toMatch(/font-size:\s*16px/);
    expect(rules(phone(tryCss), ".scope-select select")).toMatch(/font-size:\s*16px/);
    expect(rules(phone(read("./storms.css")), ".zip-search")).toMatch(/font-size:\s*16px/);
    expect(rules(phone(tryCss), ".point-form input:not([type=\"range\"])")).toMatch(/font-size:\s*16px/);
  });

  it("sizes the coordinate fields for the digits plus the padding", () => {
    expect(rules(tryCss, ".point-form input:not([type=\"range\"])")).toMatch(/width:\s*calc\(11ch \+ 26px\)/);
  });

  it("keeps the compare thumb inside the page gutter", () => {
    expect(rules(phone(tryCss), ".compare-stage")).toMatch(/margin-inline:\s*calc\(22px - var\(--gutter\)\)/);
  });

  it("keeps 200 px for the breadcrumb on a tablet", () => {
    expect(shell).toMatch(/grid-template-columns:\s*minmax\(216px, 1fr\) minmax\(200px, 360px\) auto/);
  });
});

describe("focus ring on a pressed control (U-15)", () => {
  it.each([".point-presets .button", ".point-filter-group .button", ".point-date-cell .button"])(
    "%s keeps the focus colour",
    (control) => {
      expect(rules(tryCss, `${control}[aria-pressed="true"]:focus-visible`)).toMatch(/outline-color:\s*var\(--primary\)/);
    },
  );
});

describe("focus ring on the pressed county row (U-15)", () => {
  it("keeps the focus colour", () => {
    expect(rules(read("./map.css"), '.county-row[aria-pressed="true"]:focus-visible')).toMatch(/outline-color:\s*var\(--primary\)/);
  });
});
