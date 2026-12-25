import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, type Request, test } from "@playwright/test";
import { FIXTURES, handleE2eRoute, installFixtureRoute } from "./fixtures";

function trackErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  return { consoleErrors, pageErrors };
}

test.beforeEach(async ({ page }) => {
  await installFixtureRoute(page);
});

test("/live makes one request to /api/live, none to live/now.json, and shows the freshness dot (US-02.1)", async ({ page }) => {
  const paths: string[] = [];
  page.on("request", (request) => paths.push(new URL(request.url()).pathname));
  // a new answer gets no early refresh, so a slow machine counts the same requests
  const answer = JSON.parse(await readFile(join(FIXTURES, "api", "live.json"), "utf8"));
  await page.clock.setFixedTime(answer.now.run_time);

  await page.goto("/live");
  await expect(page.locator(".live-freshness .dot")).toBeVisible();
  await page.waitForLoadState("networkidle");

  expect(paths.filter((path) => path === "/api/live")).toHaveLength(1);
  expect(paths.filter((path) => path.includes("live/now.json"))).toEqual([]);
});

test.describe("Mobile shell and responsive layout (375x812)", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("drawer open/close controls, single hamburger, mono crumb, and no horizontal overflow", async ({ page }) => {
    const { consoleErrors, pageErrors } = trackErrors(page);

    await page.goto("/storms/2026-08-28/map/39");
    await expect(page.locator(".breadcrumb")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    // Only one hamburger exists in the DOM
    const hamburgers = page.locator('button[aria-controls="route-sidebar"]');
    await expect(hamburgers).toHaveCount(1);
    await expect(hamburgers).toHaveAttribute("aria-label", "Open navigation");

    // Mono storm-date crumb stays readable without collapsing
    const dateCrumb = page.locator(".breadcrumb li.crumb-mono a");
    await expect(dateCrumb).toHaveText("2026-08-28");
    const dateBox = await dateCrumb.boundingBox();
    expect(dateBox).not.toBeNull();
    expect(dateBox!.width).toBeGreaterThanOrEqual(70);

    // Open drawer via hamburger
    await hamburgers.click();
    const drawer = page.locator('aside#route-sidebar[role="dialog"][data-mobile-open="true"]');
    await expect(drawer).toBeVisible();

    // Explicit close button inside .route-sidebar-header has >= 44x44 tap target and closes drawer
    const closeBtn = drawer.locator('.route-sidebar-header button[aria-label="Close navigation"]');
    await expect(closeBtn).toBeVisible();
    const closeBox = await closeBtn.boundingBox();
    expect(closeBox).not.toBeNull();
    expect(closeBox!.width).toBeGreaterThanOrEqual(44);
    expect(closeBox!.height).toBeGreaterThanOrEqual(44);
    await closeBtn.click();
    await expect(drawer).toBeHidden();

    // Escape closes drawer (wait for modal focus trap effect to attach)
    await hamburgers.click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".wordmark")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    // Scrim closes drawer
    await hamburgers.click();
    await expect(drawer).toBeVisible();
    await page.locator(".route-sidebar-backdrop").dispatchEvent("mousedown");
    await expect(drawer).toBeHidden();

    // Sub-tabs and no page-level horizontal overflow on storm score
    await page.goto("/storms/2026-08-28/score");
    await expect(page.locator(".sub-tabs")).toBeVisible();
    const scoreDoc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scoreDoc.scrollWidth).toBeLessThanOrEqual(scoreDoc.clientWidth);

    // Dot and no page-level horizontal overflow on /live and /pipeline/runs
    await page.goto("/live");
    await expect(page.locator(".live-freshness .dot")).toBeVisible();
    const liveDoc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(liveDoc.scrollWidth).toBeLessThanOrEqual(liveDoc.clientWidth);

    await page.goto("/pipeline/runs");
    await expect(page.locator(".sub-tabs")).toBeVisible();
    await page.getByRole("button", { name: "Services" }).click();
    await expect(page.locator(".service-list .dot").first()).toBeVisible();
    await page.keyboard.press("Escape");
    const pipeDoc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(pipeDoc.scrollWidth).toBeLessThanOrEqual(pipeDoc.clientWidth);

    // Dark theme at 375x812: rgb(12, 17, 29), mobile drawer open/close, and zero horizontal overflow
    await page.locator('button.theme-trigger[aria-label="Theme"]').click();
    await page.locator('[role="menuitemradio"]', { hasText: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).toBe("rgb(12, 17, 29)");

    await hamburgers.click();
    await expect(drawer).toBeVisible();
    await closeBtn.click();
    await expect(drawer).toBeHidden();

    const darkDoc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(darkDoc.scrollWidth).toBeLessThanOrEqual(darkDoc.clientWidth);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});

test.describe("Breadcrumb contract", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("preserves step on date crumb, plain text for unknown date, Storms crumb on /storms, explicit separators", async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackErrors(page);

    // /storms/<date>/map/39 preserves /39 on date crumb href and sets aria-current="page" only on last item
    await page.goto("/storms/2026-08-28/map/39");
    const crumbs = page.locator(".breadcrumb li");
    await expect(crumbs).toHaveCount(3);
    await expect(page.locator(".breadcrumb .crumb-sep")).toHaveCount(2);
    await expect(page.locator('.breadcrumb .crumb-sep[aria-hidden="true"]').first()).toHaveText("/");

    const stormsCrumbLink = crumbs.nth(0).locator("a");
    await expect(stormsCrumbLink).toHaveAttribute("href", "/storms");
    await expect(crumbs.nth(0).locator('[aria-current="page"]')).toHaveCount(0);

    const dateCrumbLink = crumbs.nth(1).locator("a");
    await expect(dateCrumbLink).toHaveAttribute("href", "/storms/2026-08-28/map/39");
    await expect(crumbs.nth(1).locator('[aria-current="page"]')).toHaveCount(0);

    await expect(crumbs.nth(2).locator('[aria-current="page"]')).toHaveText("Map");

    // Unknown storm date renders plain text (not a link, no aria-current)
    await page.goto("/storms/2099-01-01/map");
    const unknownDateCrumb = page.locator(".breadcrumb li").nth(1);
    await expect(unknownDateCrumb.locator("a")).toHaveCount(0);
    await expect(unknownDateCrumb.locator('[aria-current="page"]')).toHaveCount(0);
    await expect(unknownDateCrumb.locator("span.mono")).toHaveText("2099-01-01");

    // /storms renders Storms crumb while storms.json is pending, then redirects to newest storm
    let releaseStorms!: () => void;
    const stormsGate = new Promise<void>((resolve) => {
      releaseStorms = resolve;
    });
    await page.route("**/data/storms.json*", async (route) => {
      await stormsGate;
      await handleE2eRoute(route);
    });
    await page.goto("/storms", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".breadcrumb li")).toHaveCount(1);
    await expect(page.locator('.breadcrumb li [aria-current="page"]')).toHaveText("Storms");
    releaseStorms();
    // the landing rule takes the newest storm with a power file
    await expect(page).toHaveURL(/\/storms\/2024-03-21\/map$/);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});

for (const [width, height] of [
  [1280, 800],
  [1920, 1080],
] as const) {
  test.describe(`Desktop shell and routes (${width}x${height})`, () => {
    test.use({ viewport: { width, height } });

    test("sidebar collapse/expand, Ctrl+K search, theme toggle, footer link, and zero errors across routes", async ({
      page,
    }) => {
      const { consoleErrors, pageErrors } = trackErrors(page);

      await page.goto("/live");
      await expect(page.locator("h1")).toHaveText("Live · Harris County");

      // Sidebar collapse/expand (256px <-> 56px)
      const sidebar = page.locator("aside#route-sidebar");
      await expect(sidebar).toHaveAttribute("data-collapsed", "false");
      expect((await sidebar.boundingBox())!.width).toBe(256);

      await page.locator('button[aria-label="Collapse sidebar"]').click();
      await expect(sidebar).toHaveAttribute("data-collapsed", "true");
      expect((await sidebar.boundingBox())!.width).toBe(56);

      await page.locator('button[aria-label="Expand sidebar"]').click();
      await expect(sidebar).toHaveAttribute("data-collapsed", "false");
      expect((await sidebar.boundingBox())!.width).toBe(256);

      // Ctrl+K GlobalSearch modal
      await page.keyboard.press("Control+k");
      const searchDialog = page.locator('[role="dialog"][aria-label="Search Hailprint"]');
      await expect(searchDialog).toBeVisible();
      await searchDialog.locator('input[role="combobox"]').fill("2026-08-28");
      await expect(searchDialog.locator('[role="option"]').first()).toContainText("2026-08-28");
      // The options stay out of the Tab order, so Tab wraps between the input and Close.
      await page.keyboard.press("Shift+Tab");
      await expect(searchDialog.getByRole("button", { name: "Close" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(searchDialog.locator('input[role="combobox"]')).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(searchDialog).toBeHidden();

      // Theme toggle Light <-> Dark (rgb(12, 17, 29) dark bg)
      const themeTrigger = page.locator('button.theme-trigger[aria-label="Theme"]');
      await themeTrigger.click();
      await page.locator('[role="menuitemradio"]', { hasText: "Dark" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(darkBg).toBe("rgb(12, 17, 29)");

      await themeTrigger.click();
      await page.locator('[role="menuitemradio"]', { hasText: "Light" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(lightBg).toBe("rgb(255, 255, 255)");

      // Footer target="_blank" rel="noopener noreferrer"
      const sourceLink = page.locator('footer.site-footer a', { hasText: "Source code" });
      await expect(sourceLink).toHaveAttribute("target", "_blank");
      await expect(sourceLink).toHaveAttribute("rel", "noopener noreferrer");

      // Visit all core routes and verify zero errors & no horizontal overflow
      for (const route of [
        "/storms/2026-08-28/map/39",
        "/storms/2026-08-28/score",
        "/scorecard/curve",
        "/try/point",
        "/try/tune",
        "/pipeline/runs",
        "/nope",
      ]) {
        await page.goto(route);
        await expect(page.locator("main")).toBeVisible();
        const doc = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);
      }

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  });
}

test.describe("Tune max radius and Pipeline states", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("Tune reads radius_km_max from storms.json before pairs.json resolves", async ({ page }) => {
    const { consoleErrors, pageErrors } = trackErrors(page);

    const raw = JSON.parse(await readFile(join(FIXTURES, "data", "storms.json"), "utf-8"));
    raw.radius_km_max = 14;
    await page.route("**/data/storms.json*", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(raw) }),
    );
    let releasePairs!: () => void;
    const pairsGate = new Promise<void>((resolve) => {
      releasePairs = resolve;
    });
    await page.route("**/data/storms/*/pairs.json*", async (route) => {
      await pairsGate;
      await handleE2eRoute(route);
    });

    await page.goto("/try/tune");
    const radiusSlider = page.locator('.radius-slider input[type="range"]').first();
    await expect(radiusSlider).toHaveAttribute("max", "14");
    releasePairs();
    await expect(page.locator(".metric-row")).toBeVisible();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("Pipeline names each service present or missing, shows the publish age, and lists skipped_layers on /pipeline/runs", async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackErrors(page);
    const basePipeline = JSON.parse(await readFile(join(FIXTURES, "data", "pipeline.json"), "utf-8"));

    // 1) Base fixture: skipped_layers rendered on /pipeline/runs + missing IODA/EAGLE-I
    await page.goto("/pipeline/runs");
    await expect(page.locator("table[aria-label='Run log'] thead")).toContainText("Skipped");
    const runLogScroll = page.locator(".table-scroll", { has: page.locator("table[aria-label='Run log']") });
    const runLogMetrics = await runLogScroll.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(runLogMetrics.scrollWidth).toBeLessThanOrEqual(runLogMetrics.clientWidth);
    await expect(page.locator("table[aria-label='Run log'] tbody tr").first().locator("td").last()).toHaveText("3");
    await expect(page.locator(".pane-note", { hasText: "Skipped layers" })).toContainText("Skipped layers: warnings 1, internet 2");

    // 2) Verify fresh (1h ago), aging (30h ago), stale (60h ago), and stale on the publish line, never on a service
    const isoOffset = (hoursAgo: number) =>
      new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");

    for (const [hoursAgo, expectedState] of [
      [1, "fresh"],
      [30, "aging"],
      [60, "stale"],
    ] as const) {
      const doc = { ...basePipeline, run_time: isoOffset(hoursAgo) };
      await page.route("**/data/pipeline.json", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(doc) }),
      );
      await page.goto("/pipeline/runs");
      await expect(page.locator(`.service-publish .dot[data-state="${expectedState}"]`)).toBeVisible();
      await expect(page.locator(".service-publish")).toContainText(expectedState);
      await expect(page.locator(".service-list .service-state")).toContainText(["present", "missing"]);
      await expect(page.locator('.service-list .dot[data-state="stale"]')).toHaveCount(0);
    }

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});

test("a failed report file and county file leave the storm map and Compare in use", async ({ page }) => {
  const fail = (route: { fulfill: (o: { status: number }) => Promise<void> }) => route.fulfill({ status: 500 });
  await page.route("**/counties.geojson", fail);
  await page.route("**/reports.geojson*", fail);

  await page.goto("/storms/2026-08-28/map");
  const note = page.locator(".map-note");
  await expect(note).toContainText("Reports off.");
  await expect(note).toContainText("County lines off.");
  await expect(note.getByRole("button", { name: "Retry County lines" })).toBeVisible();
  await expect(page.locator(".map-overlay")).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Hail swath" }).click();
  await expect(page.getByRole("checkbox", { name: "Hail swath" })).not.toBeChecked();

  await page.unroute("**/counties.geojson");
  await note.getByRole("button", { name: "Retry" }).last().click();
  await expect(note).not.toContainText("County lines off.");

  await page.route("**/counties.geojson", fail);
  await page.goto("/try/compare");
  await expect(note).toContainText("County lines off.");
  await expect(page.locator(".map-overlay")).toHaveCount(0);
});

test("each report count names its area, in visible and in hidden text", async ({ page }) => {
  const seen: string[] = [];
  for (const path of ["/live", "/storms/2026-08-28/map", "/storms/2026-08-28/score", "/storms/2026-08-28/data", "/scorecard/table", "/try/point", "/try/compare"]) {
    await page.goto(path);
    await expect(page.locator("h1")).toBeVisible();
    await page.waitForLoadState("networkidle");
    seen.push(
      ...(await page.evaluate(() =>
        [...document.body.querySelectorAll("*")]
          .flatMap((el) => [
            [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE) ? el.textContent : null,
            el.getAttribute("aria-label"),
            el.getAttribute("title"),
          ])
          .filter((text): text is string => text !== null && /\d reports?\b/.test(text)),
      )),
    );
  }
  // The stamp and the timeline both print a count, so an empty list means that the search broke.
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.filter((text) => !/Harris County|within \d+ km/.test(text))).toEqual([]);
});

test.describe("Map credit and ZIP table", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  const openCredit = async (page: Page) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "the map draws a credit only with a basemap file");
    await page.goto("/storms/2026-08-28/map");
    const button = page.locator(".map-frame .maplibregl-ctrl-attrib-button");
    await expect(button).toBeVisible();
    return button;
  };

  test("the map credit button shows one icon", async ({ page }) => {
    const button = await openCredit(page);
    const icons = await button.evaluate((el) =>
      [getComputedStyle(el), getComputedStyle(el, "::before")]
        .filter((s) => s.backgroundImage !== "none" && !s.backgroundSize.startsWith("0px"))
        .map((s) => `${s.backgroundRepeat} ${s.backgroundPosition}`),
    );
    expect(icons).toEqual(["no-repeat 50% 50%"]);
  });

  for (const [scheme, surface, muted, filter] of [
    ["light", "rgb(255, 255, 255)", "rgb(71, 84, 103)", "none"],
    ["dark", "rgb(22, 27, 38)", "rgb(148, 150, 156)", "invert(1)"],
  ] as const) {
    test(`the map credit uses the tokens in the ${scheme} theme`, async ({ page }) => {
      await page.addInitScript((theme) => localStorage.setItem("theme", theme), scheme);
      const button = await openCredit(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      const credit = page.locator(".map-frame .maplibregl-ctrl-attrib");
      await expect(credit).toHaveCSS("background-color", surface);
      await expect(credit).toHaveCSS("color", muted);
      expect(await button.evaluate((el) => getComputedStyle(el, "::before").filter)).toBe(filter);
    });
  }

  for (const width of [1024, 1280]) {
    test(`the ZIP table fits its column at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/storms/2026-08-28/parcels");
      const scroll = page.locator(".table-scroll", { has: page.getByRole("columnheader", { name: "ZIP" }) });
      await expect(scroll).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const { scrollWidth, clientWidth } = await scroll.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });
  }
});

test.describe("Compare with failed reports", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  const failReports = async (page: Page) => {
    await page.route("**/reports.geojson*", (route) => route.fulfill({ status: 500 }));
    await page.goto("/try/compare");
    await page.getByRole("button", { name: "SPC: Off" }).click();
    return page.locator(".map-note");
  };

  test("one reports part names both dates beside the county part", async ({ page }) => {
    await page.route("**/counties.geojson", (route) => route.fulfill({ status: 500 }));
    const note = await failReports(page);
    const a = await page.getByLabel("Storm date A").inputValue();
    const b = await page.getByLabel("Storm date B").inputValue();
    await expect(note.locator("span")).toHaveText([`${a} and ${b} reports off. Retry `, "County lines off. Retry "]);
  });

  test("with one date on both sides, one Retry loads both sides", async ({ page }) => {
    const note = await failReports(page);
    const a = await page.getByLabel("Storm date A").inputValue();
    await page.getByLabel("Storm date B").selectOption(a);
    await expect(note.locator("span")).toHaveText([`${a} reports off. Retry `]);

    await page.unroute("**/reports.geojson*");
    await note.getByRole("button", { name: "Retry" }).click();
    await expect(note).toHaveCount(0);
    // Side A keeps the date. A new date on side B shows whether side A got its reports.
    const options = await page.getByLabel("Storm date B").locator("option").evaluateAll((all) =>
      all.map((o) => (o as HTMLOptionElement).value),
    );
    await page.getByLabel("Storm date B").selectOption(options.find((value) => value !== a)!);
    await expect(note).toHaveCount(0);
  });
});

/** Open the storm map and pick a point, so the inspector shows. */
async function openInspector(page: Page) {
  await page.goto("/storms/2026-08-28/map");
  const canvas = page.locator(".map-frame .maplibregl-canvas").first();
  await expect(canvas).toBeVisible();
  // A click before the style loads picks nothing, so the click repeats until the inspector opens.
  await expect(async () => {
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.42, box.y + box.height * 0.36);
    await expect(page.locator(".inspector")).toBeVisible({ timeout: 1000 });
  }).toPass();
}

test.describe("Point inspector receipt", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the receipt button of the first list holds one line of text", async ({ page }) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "the map draws its canvas only with a basemap file");
    await openInspector(page);
    const chip = page.locator(".inspector > .receipt-list .chip").first();
    await expect(chip).toHaveText("swath.geojson");
    await page.evaluate(() => document.fonts.ready);
    const lines = await chip.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    });
    expect(lines).toBe(1);
  });
});

for (const [width, height] of [
  [1280, 720],
  [375, 812],
] as const) {
  test.describe(`Map credit stays clear (${width}x${height})`, () => {
    test.use({ viewport: { width, height } });

    for (const path of ["/live", "/storms/2026-08-28/map", "/try/compare"]) {
      for (const failed of [false, true]) {
        test(`nothing covers the credit on ${path}${failed ? " with failed files" : ""}`, async ({ page }) => {
          test.skip(!existsSync("public/basemap.pmtiles"), "the map draws a credit only with a basemap file");
          if (failed) {
            await page.route("**/counties.geojson", (route) => route.fulfill({ status: 500 }));
            await page.route("**/reports.geojson*", (route) => route.fulfill({ status: 500 }));
          }
          await page.goto(path);
          // Compare asks for reports only when its SPC layer is on.
          if (failed && path === "/try/compare") await page.getByRole("button", { name: "SPC: Off" }).click();
          // Compare has its credit under the maps, in the page flow.
          const compare = path === "/try/compare";
          const credit = compare ? page.locator(".compare-credit") : page.locator(".maplibregl-ctrl-attrib").first();
          await expect(credit).toBeVisible();
          if (failed) await expect(page.locator(".map-note")).toContainText("County lines off.");
          await page.waitForLoadState("networkidle");
          const hit = await credit.evaluate((el) => {
            el.scrollIntoView({ block: "center", behavior: "instant" });
            const box = el.getBoundingClientRect();
            const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return top !== null && el.contains(top) ? "credit" : (top?.outerHTML.slice(0, 80) ?? "nothing");
          });
          expect(hit).toBe("credit");
          const column = page.locator(".map-controls");
          if (!failed && height >= 720 && width >= 1024 && (await column.count()) > 0) {
            expect(await column.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
          }
        });
      }
    }
  });
}

for (const [width, height] of [
  [1280, 720],
  [1920, 1080],
] as const) {
  test.describe(`Map panels with the inspector open (${width}x${height})`, () => {
    test.use({ viewport: { width, height } });

    test("the panels over the map stay in the frame and clear of the credit", async ({ page }) => {
      test.skip(!existsSync("public/basemap.pmtiles"), "the map draws a credit only with a basemap file");
      await openInspector(page);
      // The fixture has no power file, so the style gives the inspector the height that real data gives it.
      await page.addStyleTag({ content: ".inspector { min-height: 75rem; }" });
      const credit = page.locator(".map-frame .maplibregl-ctrl-attrib");
      const hit = await credit.evaluate((el) => {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const box = el.getBoundingClientRect();
        const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return top !== null && el.contains(top) ? "credit" : (top?.outerHTML.slice(0, 80) ?? "nothing");
      });
      expect(hit).toBe("credit");
      const past = await page.locator(".map-stage").evaluate((stage) => {
        const frame = stage.querySelector(".map-frame")!.getBoundingClientRect();
        return [...stage.querySelectorAll(".map-controls, .map-legends")]
          .filter((el) => getComputedStyle(el).position === "absolute")
          .filter((el) => el.getBoundingClientRect().bottom > frame.bottom)
          .map((el) => el.className);
      });
      expect(past).toEqual([]);
      const empty = await page.locator(".map-stage").evaluate((stage) => {
        const last = Math.max(...[...stage.children].map((el) => el.getBoundingClientRect().bottom));
        return stage.getBoundingClientRect().bottom - last;
      });
      expect(empty).toBeLessThan(1);
    });
  });
}

test.describe("Map panel width", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("a control panel over the map is 224 px wide and 12 px from the frame", async ({ page }) => {
    await page.goto("/storms/2026-08-28/map");
    await expect(page.locator(".map-controls .layers")).toBeVisible();
    const box = await page.locator(".map-stage").evaluate((stage) => {
      const frame = stage.querySelector(".map-frame")!.getBoundingClientRect();
      const panel = stage.querySelector(".map-pin-controls")!.getBoundingClientRect();
      return { width: panel.width, right: frame.right - panel.right, top: panel.top - frame.top };
    });
    expect(box).toEqual({ width: 224, right: 12, top: 12 });
  });
});

for (const failed of ["neither", "A", "B"] as const) {
  test(`Compare prints one credit under the maps with the swath of side ${failed} failed`, async ({ page }) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "a map shows a credit only with a basemap file");
    await page.goto("/try/compare");
    if (failed !== "neither") {
      const date = await page.getByLabel(`Storm date ${failed}`).inputValue();
      await page.route(`**/${date}/swath.geojson*`, (route) => route.fulfill({ status: 500 }));
      await page.reload();
      await expect(page.locator(".compare-error")).toHaveCount(1);
    }
    await expect(page.locator(".compare-map .maplibregl-canvas")).toHaveCount(2);
    await page.waitForLoadState("networkidle");
    const credit = page.getByText("Protomaps, OpenStreetMap", { exact: true });
    await expect(credit).toHaveCount(1);
    await expect(page.locator(".maplibregl-ctrl-attrib")).toHaveCount(0);
    for (const swipe of ["0", "50", "100"]) {
      await page.locator(".compare-swipe").fill(swipe);
      const hit = await credit.evaluate((el) => {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const box = el.getBoundingClientRect();
        const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        const gap = box.top - document.querySelector(".compare-stage")!.getBoundingClientRect().bottom;
        return { top: top === el, gap };
      });
      expect(hit).toEqual({ top: true, gap: 8 });
    }
  });
}

test("a Ctrl-click on a search result keeps the focus in the dialog, and a county result opens in this tab", async ({ page }) => {
  await page.goto("/storms/2026-08-28/data");
  await page.getByRole("button", { name: "Search" }).first().click();
  const input = page.getByRole("combobox", { name: "Search Hailprint" });
  const tab = page.context().waitForEvent("page");
  await page.getByRole("option").first().click({ modifiers: ["ControlOrMeta"] });
  await (await tab).close();
  await expect(input).toBeFocused();

  await input.fill("Fort Bend");
  await page.getByRole("option", { name: /Fort Bend/ }).click({ modifiers: ["ControlOrMeta"] });
  await expect(page.locator(".search-dialog")).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
});

/** A route change the way the app makes one, so the page does not reload. */
async function goTo(page: Page, path: string) {
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

const STORM = "/storms/2026-08-28/map";
const OTHER = "/storms/2026-06-02/map";
// the one fixture storm with a power file and a report near the crop edge
const POWER_STORM = "/storms/2024-03-21/map";

test.describe("Map basemap assets (U-01)", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the sprite and every glyph range come from the site, from zoom 7 to 15", async ({ page }) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "the map asks for glyphs only with a basemap file");
    const external: string[] = [];
    const bad: string[] = [];
    const served: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith("http") && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") external.push(url.href);
    });
    page.on("response", (response) => {
      const path = decodeURIComponent(new URL(response.url()).pathname);
      if (!path.startsWith("/basemap/")) return;
      // the dev server answers a missing file with the HTML shell
      if (!response.ok() || (response.headers()["content-type"] ?? "").includes("text/html")) bad.push(path);
      else served.push(path);
    });
    await page.goto(STORM);
    await expect(page.locator(".map-frame .maplibregl-canvas")).toBeVisible();
    await page.waitForLoadState("networkidle");
    // the fit of the swath is near zoom 9: out past zoom 7, then in past zoom 15
    for (const [button, clicks] of [["Zoom out", 3], ["Zoom in", 10]] as const) {
      for (let i = 0; i < clicks; i++) {
        await page.locator(".map-frame").getByRole("button", { name: button }).click();
        await page.waitForTimeout(400);
      }
      await page.waitForLoadState("networkidle");
    }
    expect(external).toEqual([]);
    expect(bad).toEqual([]);
    expect(served.some((path) => path.startsWith("/basemap/sprites/v4/light"))).toBe(true);
    expect(served.some((path) => path.startsWith("/basemap/fonts/"))).toBe(true);
  });
});

test.describe("Map click at 1024 px (U-02)", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("the map stays in the viewport and the panel holds the focus", async ({ page }) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "the map draws its canvas only with a basemap file");
    await openInspector(page);
    await expect(page.locator(".inspector")).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator(".map-frame")).toBeInViewport({ ratio: 0.5 });
  });
});

test("playback stops on a new storm date (U-03)", async ({ page }) => {
  await page.goto(STORM);
  const play = page.locator(".time-play");
  await play.click();
  await expect(play).toHaveText("Pause");
  await goTo(page, OTHER);
  await expect(page.locator(".breadcrumb")).toContainText("2026-06-02");
  await expect(play).toHaveText("Play");
  await page.waitForLoadState("networkidle");
  const range = page.getByRole("slider", { name: "Map time" });
  const at = await range.inputValue();
  await page.waitForTimeout(1000);
  expect(await range.inputValue()).toBe(at);
});

test.describe("Location pin and inspector", () => {
  const inHarris = { latitude: 29.76, longitude: -95.37 };
  test.use({ geolocation: inHarris, permissions: ["geolocation"] });

  test("Clear pin moves the focus to Pin location (U-09)", async ({ page }) => {
    await page.goto(STORM);
    await page.getByRole("button", { name: "Pin location" }).click();
    await page.getByRole("button", { name: "Clear pin" }).click();
    await expect(page.getByRole("button", { name: "Pin location" })).toBeFocused();
  });

  test("Clear pin during a locate request keeps the focus on Pin location (U-09)", async ({ page }) => {
    // the first request answers, the second one stays open
    await page.addInitScript(() => {
      let calls = 0;
      navigator.geolocation.getCurrentPosition = (success) => {
        if (calls++ === 0) success({ coords: { longitude: -95.37, latitude: 29.76, accuracy: 10 } } as GeolocationPosition);
      };
    });
    await page.goto(STORM);
    await page.getByRole("button", { name: "Pin location" }).click();
    await expect(page.getByRole("button", { name: "Clear pin" })).toBeVisible();
    await page.getByRole("button", { name: "Pin location" }).click();
    await page.getByRole("button", { name: "Clear pin" }).click();
    await expect(page.getByRole("button", { name: "Pin location" })).toBeFocused();
  });

  test("a new publish keeps the open inspector (U-11)", async ({ page }) => {
    let published = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/data/storms.json*", async (route) => {
      const index = JSON.parse(await readFile(join(FIXTURES, "data", "storms.json"), "utf8"));
      index.run_time = `2026-10-31T00:00:0${published}Z`;
      await route.fulfill({ json: index });
    });
    await page.route(/\/2026-08-28\/swath\.geojson/, async (route) => {
      if (published > 0) await held;
      await route.fallback();
    });
    await page.goto(STORM);
    await page.getByRole("button", { name: "Pin location" }).click();
    const inspector = page.locator(".inspector");
    await inspector.evaluate((el) => el.setAttribute("data-mark", "first"));
    published = 1;
    const reload = page.waitForRequest(/\/2026-08-28\/swath\.geojson/);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await reload;
    await expect(inspector).toHaveAttribute("data-mark", "first");
    release();
    await page.waitForLoadState("networkidle");
    await expect(inspector).toHaveAttribute("data-mark", "first");
  });

  test("a new publish keeps the nearest report until its file arrives (U-11)", async ({ page }) => {
    let published = 0;
    await page.route("**/data/storms.json*", async (route) => {
      const index = JSON.parse(await readFile(join(FIXTURES, "data", "storms.json"), "utf8"));
      index.run_time = `2026-10-31T00:00:0${published}Z`;
      await route.fulfill({ json: index });
    });
    await page.route(/\/2026-08-28\/reports\.geojson/, async (route) => {
      if (published === 0) await route.fallback(); // the second request stays open
    });
    await page.goto(STORM);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Pin location" }).click();
    const inspector = page.locator(".inspector");
    await expect(inspector).toBeVisible();
    const before = await inspector.innerText();
    published = 1;
    const reload = page.waitForRequest(/\/2026-08-28\/reports\.geojson/);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await reload;
    await page.waitForTimeout(500);
    expect(await inspector.innerText()).toBe(before);
  });

  test("Inspect waits for the swath", async ({ page }) => {
    await page.route(/\/2026-08-28\/swath\.geojson/, (route) => route.fulfill({ status: 500 }));
    await page.goto(STORM);
    await expect(page.locator(".map-frame .maplibregl-canvas")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("button", { name: "Inspect map centre" })).toBeDisabled();
  });

  test.describe("375 px", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("the sheet opens once for a pin, not again on each date (U-11)", async ({ page }) => {
      await page.goto(STORM);
      await page.getByRole("button", { name: "Pin location" }).click();
      await page.locator(".inspector").getByRole("button", { name: "Close" }).click();
      const swath = page.waitForResponse(/\/2026-06-02\/swath\.geojson/);
      await goTo(page, OTHER);
      await swath;
      await page.waitForTimeout(800);
      await expect(page.getByRole("button", { name: "Clear pin" })).toBeVisible();
      await expect(page.locator(".inspector")).toHaveCount(0);
    });

    test("the sheet stays closed after a visit to another tab (U-11)", async ({ page }) => {
      await page.goto(STORM);
      await page.getByRole("button", { name: "Pin location" }).click();
      await page.locator(".inspector").getByRole("button", { name: "Close" }).click();
      await goTo(page, STORM.replace("/map", "/score"));
      await expect(page.locator(".map-frame")).toHaveCount(0);
      await goTo(page, STORM);
      await expect(page.getByRole("button", { name: "Clear pin" })).toBeVisible();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(800);
      await expect(page.locator(".inspector")).toHaveCount(0);
    });
  });

  test("a late location answer leaves the search dialog in front (U-08)", async ({ page }) => {
    await page.addInitScript(() => {
      navigator.geolocation.getCurrentPosition = (success) => {
        Object.assign(window, {
          answer: () => success({ coords: { longitude: -95.37, latitude: 29.76, accuracy: 5 } } as GeolocationPosition),
        });
      };
    });
    await page.goto(STORM);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Pin location" }).click();
    await page.keyboard.press("Control+k");
    const dialog = page.locator(".search-dialog");
    await expect(dialog).toBeVisible();
    await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
    await expect(page.locator(".inspector")).toBeVisible();
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".inspector")).toBeVisible();
  });

  test.describe("375 px, open dialog", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("a late sheet waits until the search dialog closes (U-08)", async ({ page }) => {
      await page.addInitScript(() => {
        navigator.geolocation.getCurrentPosition = (success) => {
          Object.assign(window, {
            answer: () => success({ coords: { longitude: -95.37, latitude: 29.76, accuracy: 5 } } as GeolocationPosition),
          });
        };
      });
      await page.goto(STORM);
      await page.waitForLoadState("networkidle");
      await page.getByRole("button", { name: "Pin location" }).click();
      await page.keyboard.press("Control+k");
      const dialog = page.locator(".search-dialog");
      await expect(dialog).toBeVisible();
      await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
      await expect(page.locator(".map-pin-controls").getByText("Clear pin")).toHaveCount(1);
      await page.waitForTimeout(300);
      await expect(page.locator(".inspector")).toHaveCount(0);
      await expect(page.locator(".top-bar[inert]")).toHaveCount(0);
      await page.keyboard.type("katy");
      await expect(dialog.getByRole("combobox")).toHaveValue("katy");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(page.locator(".inspector")).toBeVisible();
      await expect(page.locator(".inspector :focus")).toHaveCount(1);
    });

    test("a slow swath never opens the sheet behind the search dialog (U-08)", async ({ page }) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(/\/2026-08-28\/swath\.geojson/, async (route) => {
        await held;
        await route.fallback();
      });
      await page.goto(STORM);
      await page.getByRole("button", { name: "Pin location" }).click();
      await expect(page.locator(".map-pin-controls").getByText("Clear pin")).toHaveCount(1);
      await page.keyboard.press("Control+k");
      const dialog = page.locator(".search-dialog");
      await expect(dialog).toBeVisible();
      const swath = page.waitForResponse(/\/2026-08-28\/swath\.geojson/);
      release();
      await swath;
      await page.waitForTimeout(800);
      await expect(page.locator(".inspector")).toHaveCount(0);
      await expect(dialog.locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(page.locator(".inspector")).toBeVisible();
    });
  });

  test("a new publish keeps the default step (U-11)", async ({ page }) => {
    let published = 0;
    await page.route("**/data/storms.json*", async (route) => {
      const index = JSON.parse(await readFile(join(FIXTURES, "data", "storms.json"), "utf8"));
      index.run_time = `2026-10-31T00:00:0${published}Z`;
      await route.fulfill({ json: index });
    });
    await page.route(/\/power\.json/, async (route) => {
      if (published === 0) await route.fallback(); // the second request stays open
    });
    await page.goto(POWER_STORM);
    await page.waitForLoadState("networkidle");
    const slider = page.locator(".time-range");
    const before = await slider.inputValue();
    published = 1;
    const reload = page.waitForRequest(/\/power\.json/);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await reload;
    await page.waitForTimeout(500);
    await expect(slider).toHaveValue(before);
  });

  test("a location answer after the map tab closes picks nothing (U-11)", async ({ page }) => {
    await page.addInitScript(() => {
      navigator.geolocation.getCurrentPosition = (success) => {
        // a point in Fort Bend County
        Object.assign(window, {
          answer: () => success({ coords: { longitude: -95.77, latitude: 29.53, accuracy: 5 } } as GeolocationPosition),
        });
      };
    });
    await page.goto(POWER_STORM);
    await expect(page.locator(".map-frame .maplibregl-canvas")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Pin location" }).click();
    await goTo(page, POWER_STORM.replace("/map", "/data"));
    const county = page.locator(".pane select").first();
    await expect(county).toHaveValue("48201");
    await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
    await page.waitForTimeout(300);
    await expect(county).toHaveValue("48201");
  });
});

test("the map skeleton shows while the map is not ready (U-12)", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // createMap waits for this probe, so the map stays not ready while the swath is ready
  await page.route("**/basemap.pmtiles", async (route) => {
    if (route.request().method() === "HEAD") await held;
    await route.continue();
  });
  const swath = page.waitForResponse(/swath\.geojson/);
  await page.goto(STORM);
  await swath;
  await expect(page.locator(".map-overlay .skeleton-map")).toBeVisible({ timeout: 2000 });
  release();
  await expect(page.locator(".map-overlay")).toHaveCount(0);
});

test.describe("Keyboard map pick (U-13)", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("Inspect centre opens the inspector at the map centre", async ({ page }) => {
    await page.goto(STORM);
    const inspect = page.getByRole("button", { name: "Inspect map centre" });
    await expect(inspect).toBeEnabled();
    await inspect.press("Enter");
    await expect(page.locator(".inspector")).toBeVisible();
    await expect(page.locator(".inspector")).toContainText("Position");
  });
});

test.describe("Storm pane states and overlays", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("one Escape closes only the top overlay (U-08)", async ({ page }) => {
    await openInspector(page);
    const inspector = page.locator(".inspector");
    await page.locator(".scope-rail").getByRole("button", { name: "Dates" }).click();
    const drawer = page.getByRole("dialog", { name: "Storm dates" });
    // the focus shows that the drawer effects ran
    await expect(drawer.getByRole("button", { name: "Close" })).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(inspector).toBeVisible();
    // the focus shows that the drawer left the overlay stack
    await expect(page.locator(".scope-rail").getByRole("button", { name: "Dates" })).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
  });

  test("Inspect on map carries the point and leaves the Point check pin (U-05)", async ({ page }) => {
    await page.goto("/try/point");
    await page.getByRole("button", { name: /Downtown/ }).click();
    const pinned = await page.locator(".pane, main").first().innerText();
    expect(pinned).toContain("29.7604");

    await goTo(page, "/storms/2026-08-28/score");
    await page.getByRole("button", { name: /^Inspect #/ }).first().click();
    const coordinates = await page.locator(".peek-drawer dt:has-text('Coordinates') + dd").innerText();
    await page.getByRole("button", { name: "Inspect on map" }).click();
    await expect(page.locator(".inspector")).toContainText(coordinates);

    await goTo(page, "/try/point");
    await expect(page.locator("main")).toContainText("29.7604");
    await expect(page.locator("main")).not.toContainText(coordinates);
  });

  test("a date change before the map is ready drops the point of Inspect on map (U-05)", async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/basemap.pmtiles", async (route) => {
      if (route.request().method() === "HEAD") await held;
      await route.continue();
    });
    await page.goto("/storms/2026-08-28/score");
    await page.getByRole("button", { name: /^Inspect #/ }).first().click();
    await page.getByRole("button", { name: "Inspect on map" }).click();
    await expect(page.getByRole("region", { name: "Map of the hail swath" })).toBeVisible();
    const swath = page.waitForResponse(/2026-06-02\/swath\.geojson/);
    await goTo(page, OTHER);
    await swath;
    release();
    await expect(page.locator(".map-overlay")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Inspect map centre" })).toBeEnabled();
    await expect(page.locator(".inspector")).toHaveCount(0);
  });

  test("a failed reports file shows an error on the Score tab and a note on the timeline (U-07)", async ({ page }) => {
    await page.route("**/reports.geojson*", (route) => route.fulfill({ status: 500 }));
    await page.goto("/storms/2026-08-28/score");
    await expect(page.locator(".pane .state-error")).toContainText("reports.geojson");
    await expect(page.locator(".pane .state-error").getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.locator(".stamp-fact").first()).toHaveText("reports not available");

    await goTo(page, "/storms/2026-08-28/map");
    await expect(page.locator(".timeline-empty-reports")).toHaveText("Reports not available");
  });
});

test.describe("Storm date with a power file (T-03)", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the county fill shows its legend and paints the map", async ({ page }) => {
    test.skip(!existsSync("public/basemap.pmtiles"), "the map draws its canvas only with a basemap file");
    // a colour that no other layer holds, so each pixel of it comes from the county fill
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        const tokens = [1, 2, 3, 4, 5].map((n) => `--out-${n}: #ff00ff !important;`).join("");
        style.textContent = `:root:root { ${tokens} }`;
        document.head.append(style);
      });
    });
    const painted = async () => {
      const png = await page.locator(".map-frame .maplibregl-canvas").screenshot({
        // the legend swatches use the same tokens
        style: ".map-controls, .map-legends, .maplibregl-marker { visibility: hidden !important; }",
      });
      return page.evaluate(async (bytes) => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i]! - data[i + 1]! > 80 && data[i + 2]! - data[i + 1]! > 80) count += 1;
        }
        return count;
      }, [...png]);
    };

    await page.goto(POWER_STORM);
    await expect(page.getByRole("region", { name: "Customers without power" })).toContainText("Customers out");
    await expect.poll(painted).toBeGreaterThan(1000);

    await page.getByRole("radio", { name: "None" }).check();
    await expect.poll(painted).toBe(0);
  });

  test("the Score tab counts the report near the crop edge", async ({ page }) => {
    await page.goto(POWER_STORM.replace("/map", "/score"));
    // Oracle: the storms.json entry that publish wrote, 8 scored and 1 excluded of 9 reports
    await expect(page.locator(".pane")).toContainText("8 scored reports \u00b7 1 near crop edge");
  });
});

test("Live starts its request at once and the loads of the left storm dates abort (S-01)", async ({ page }) => {
  const held: Request[] = [];
  const failed = new Set<Request>();
  page.on("requestfailed", (request) => failed.add(request));
  await page.route("**/data/storms/**", (route) => {
    held.push(route.request());
  });
  const dates = ["2026-08-28", "2026-06-02", "2026-04-30"];
  const asked = (date: string) => held.some((request) => request.url().includes(`/${date}/`));
  await page.goto(STORM);
  for (const date of dates) {
    await goTo(page, `/storms/${date}/map`);
    await expect(page.locator(".breadcrumb")).toContainText(date);
    // the third date can wait for a slot, so only the first two must hold a request
    if (date !== dates[2]) await expect.poll(() => asked(date)).toBe(true);
  }
  const live = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/live", { timeout: 1000 });
  await page.getByRole("link", { name: "Live", exact: true }).click();
  await live;
  await expect.poll(() => held.filter((request) => !failed.has(request)).length).toBe(0);
});
