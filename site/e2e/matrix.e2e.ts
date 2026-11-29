import { expect, test } from "@playwright/test";
import { installFixtureRoute } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await installFixtureRoute(page);
});

for (const [width, height] of [
  [1280, 800],
  [1920, 1080],
] as const) {
  test(`HSS matrix fits its pane at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/scorecard/curve");
    const scroll = page.locator(".table-scroll", { has: page.locator("table.table-fit") });
    await expect(scroll.locator("table")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const { scrollWidth, clientWidth } = await scroll.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    // A pane that grows to the matrix width would pass the check above and scroll the page.
    const doc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);

    if (width === 1280) {
      await expect(
        page.getByRole("columnheader", { name: "≥ 0.75 in (19.05 mm)", exact: true }),
      ).toBeVisible();
    }
  });
}
