import type { ComponentChild, VNode } from "preact";
import { expect, it } from "vitest";
import { MapNote } from "./map-note";

const part = (status: string) => ({ status, retry: () => {} });

function textOf(node: ComponentChild): string {
  if (Array.isArray(node)) return node.map((child) => textOf(child as ComponentChild)).join("");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  return textOf((node as VNode<{ children?: ComponentChild }>).props.children);
}

it("names each failed part with its own Retry, and nothing when all is well", () => {
  expect(MapNote({ basemap: true, parts: { Reports: part("ready"), "County lines": part("loading") } })).toBeNull();
  expect(textOf(MapNote({ basemap: true, parts: { Reports: part("error"), "County lines": part("ready") } })).trim()).toBe(
    "Reports off. Retry",
  );
  expect(textOf(MapNote({ basemap: false, parts: { Reports: part("error"), "County lines": part("error") } })).trim()).toBe(
    "No basemap file. Reports off. Retry County lines off. Retry",
  );
});
