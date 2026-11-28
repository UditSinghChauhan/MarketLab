/**
 * Renders the images in public/ that are derived from the product itself:
 *
 *   og.png                 link-preview image: a real terminal screenshot
 *                          composed with the name and pitch (scripts/og.html)
 *   apple-touch-icon.png   180 px home-screen icon
 *   icon-192.png, icon-512.png   web manifest icons
 *   tour/*.webp            the landing page's product tour: terminal,
 *                          inspector and verified replay, at 1x and 2x,
 *                          plus a phone crop of each (tour/*-phone-*.webp)
 *
 * Usage: start the app (`npm run build && npm start`, or the dev servers), then
 *   BASE_URL=http://localhost:8080 npm run assets -w @marketlab/web
 * Set CHROME_PATH to use an installed Chrome instead of Playwright's browser.
 */

/* global document, window, HTMLElement, Image, getComputedStyle -- used only inside page.evaluate, which runs in the browser */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../public");
const fonts = path.resolve(here, "../../../node_modules/@fontsource/ibm-plex-sans/files");
const baseUrl = process.env.BASE_URL ?? "http://localhost:8080";
/**
 * The desktop tour: the whole 1280 × 800 terminal, the narrowest width with its
 * three-column layout, captured at 2x. On wide screens the landing page shows
 * it TOUR_SHOWN px wide (ProductTour's `sizes`): at least 90 % of its real size.
 */
const FRAME = { width: 1280, height: 800, scale: 2 };
const TOUR_SHOWN = 1232;
if (TOUR_SHOWN / FRAME.width < 0.9) {
  throw new Error(
    `A ${String(FRAME.width)} px frame shown at ${String(TOUR_SHOWN)} px is under 90 %`,
  );
}
/** Widths of each tour image, 1x and 2x, so neither is resampled; both are in `srcset`. */
const TOUR_WIDTHS = [FRAME.width, FRAME.width * FRAME.scale];
/**
 * The phone crops: a 400 × 600 CSS px region of the product at a phone's width,
 * so its text shows at about its real size on a phone. Rendered at 3x.
 */
const PHONE = { width: 400, height: 600, scale: 3 };
const PHONE_WIDTHS = [800, 1200];
/** What a crop's bottom edge may not cut through: rows of a table, list or book, text, controls. */
const ROWS = "tr, li, button, p, h1, h2, h3, dt, dd, label, input, select, svg, img";

const dataUrl = async (file, type) =>
  `data:${type};base64,${(await readFile(file)).toString("base64")}`;

const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <path d="M2 6h2v14H2zM5 10h2v10H5zM8 14h2v6H8z" fill="#0F7A50"/>
  <path d="M14 14h2v6h-2zM17 10h2v10h-2zM20 6h2v14h-2z" fill="#C8323A"/>
  <path d="M12 3v18" stroke="#121A26" stroke-width="1.25" stroke-dasharray="1.5 1.5"/>
</svg>`;

// CHROME_PATH points at an existing Chrome when Playwright's own browser is not installed.
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
);
try {
  // 1. A real screenshot of the terminal, with live data and the guide dismissed.
  const terminal = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  await terminal.addInitScript(() => {
    localStorage.setItem("marketlab.guide", "done");
  });
  await terminal.goto(`${baseUrl}/terminal/ORBT`);
  await terminal.getByRole("status").filter({ hasText: "Live" }).waitFor();
  await terminal.getByRole("img", { name: /Price chart/ }).waitFor();
  await terminal.waitForTimeout(1_500);
  const screenshot = await terminal.screenshot({ type: "png" });
  await terminal.close();

  // 2. The link-preview image.
  const template = await readFile(path.join(here, "og.html"), "utf8");
  const html = template
    .replace(
      "{{font400}}",
      await dataUrl(path.join(fonts, "ibm-plex-sans-latin-400-normal.woff2"), "font/woff2"),
    )
    .replace(
      "{{font600}}",
      await dataUrl(path.join(fonts, "ibm-plex-sans-latin-600-normal.woff2"), "font/woff2"),
    )
    .replace("{{mark}}", MARK)
    .replace("{{screenshot}}", `data:image/png;base64,${screenshot.toString("base64")}`);
  const og = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await og.setContent(html, { waitUntil: "load" });
  await og.waitForFunction("document.fonts.status === 'loaded'");
  await og.screenshot({ path: path.join(publicDir, "og.png"), type: "png" });
  await og.close();

  // 3. Icons, drawn from the favicon. The mark sits inside the maskable safe zone.
  const favicon = await readFile(path.join(publicDir, "favicon.svg"), "utf8");
  const inner = favicon.replace(/<rect[^>]*\/>/, "");
  for (const [file, size] of [
    ["apple-touch-icon.png", 180],
    ["icon-192.png", 192],
    ["icon-512.png", 512],
  ]) {
    const icon = await browser.newPage({ viewport: { width: size, height: size } });
    await icon.setContent(
      `<body style="margin:0;background:#121820;display:grid;place-items:center;height:100vh">
         <div style="width:66%;height:66%">${inner.replace("<svg ", '<svg width="100%" height="100%" ')}</div>
       </body>`,
    );
    await icon.screenshot({ path: path.join(publicDir, file), type: "png" });
    await icon.close();
  }

  // 4. The landing page's product tour: the terminal, the inspector tracing an
  //    order, and a finished verified replay, each in two widths of WebP.
  await renderTour(browser);
  await renderPhoneTour(browser);
  console.log(`Rendered og.png, icons and tour images into ${publicDir}`);
} finally {
  await browser.close();
}

async function renderTour(browser) {
  const page = await browser.newPage({
    viewport: { width: FRAME.width, height: FRAME.height },
    deviceScaleFactor: FRAME.scale,
  });
  await page.addInitScript(() => localStorage.setItem("marketlab.guide", "done"));
  const shots = {};

  await page.goto(`${baseUrl}/terminal/ORBT`);
  await page.getByRole("img", { name: /Price chart/ }).waitFor();
  const buy = page.getByRole("button", { name: /^Buy 10 ORBT/ });
  // The ticket enables its button once the book and the account have loaded.
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent?.startsWith("Buy 10 ORBT") && !b.disabled,
    ),
  );
  await buy.click();
  await page.getByText("Bought 10 ORBT").waitFor();
  await page.waitForTimeout(1_500);
  shots.terminal = await page.screenshot({ type: "png" });

  await page.keyboard.press("i");
  await page
    .getByRole("dialog", { name: "Engine inspector" })
    .getByText("Matched by the engine")
    .waitFor();
  // The dialog focuses its Close button for keyboard users; a still image reads better without the ring.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.waitForTimeout(500);
  shots.inspector = await page.screenshot({ type: "png" });

  await page.goto(`${baseUrl}/replay`);
  await page
    .getByText(/Your browser replayed [\d,]+ engine commands/)
    .waitFor({ timeout: 120_000 });
  await page.waitForTimeout(1_000);
  shots.replay = await page.screenshot({ type: "png" });

  await writeWebp(browser, shots, TOUR_WIDTHS, "");
  await page.close();
}

/**
 * The tour on a phone: the full terminal at 1280 px would be unreadable at
 * 340 px wide, so each tab gets a crop of the product at a phone's own width,
 * all in one frame so switching tabs never changes the image's height.
 */
async function renderPhoneTour(browser) {
  const page = await browser.newPage({
    viewport: { width: PHONE.width, height: 900 },
    deviceScaleFactor: PHONE.scale,
    isMobile: true,
    hasTouch: true,
  });
  await page.addInitScript(() => localStorage.setItem("marketlab.guide", "done"));
  /**
   * The frame, from `top` (viewport px) down, at the page's full width. It ends
   * on a row boundary: the content stops at the lowest line that no row inside
   * `scope` crosses, and the strip under it is painted the colour behind that
   * row, so no row is cut in half and every frame keeps the same size.
   */
  const crop = async (top, scope) => {
    const y = await page.evaluate((top) => top + window.scrollY, top);
    const bottom = y + PHONE.height;
    const end = await scope.evaluate(rowBoundary, { top: y, limit: bottom, rows: ROWS });
    if (end.y < bottom) {
      await page.evaluate(
        ({ from, to, color }) => {
          const cover = document.createElement("div");
          cover.id = "tour-crop-cover";
          cover.style.cssText = `position:absolute;left:0;right:0;top:${String(from)}px;height:${String(to - from)}px;background:${color};z-index:2147483647`;
          document.body.append(cover);
        },
        { from: end.y, to: bottom, color: end.color },
      );
    }
    try {
      return await page.screenshot({
        type: "png",
        fullPage: true,
        clip: { x: 0, y, width: PHONE.width, height: PHONE.height },
      });
    } finally {
      await page.evaluate(() => document.getElementById("tour-crop-cover")?.remove());
    }
  };
  const shots = {};

  // The ticket, after a market buy, and the top of the book under it.
  await page.goto(`${baseUrl}/terminal/ORBT`);
  await page.getByRole("img", { name: /Price chart/ }).waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent?.startsWith("Buy 10 ORBT") && !b.disabled,
    ),
  );
  await page.getByRole("button", { name: /^Buy 10 ORBT/ }).click();
  await page.getByText("Bought 10 ORBT").waitFor();
  await page.waitForTimeout(1_500);
  const ticket = page.getByRole("region", { name: "Place an order" });
  await ticket.scrollIntoViewIfNeeded();
  shots.terminal = await crop((await ticket.boundingBox()).y, page.locator("main"));

  // The inspector fills a phone's screen; the crop is its top: the request path.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: /^Inspector/ }).click();
  const inspector = page.getByRole("dialog", { name: "Engine inspector" });
  await inspector.getByText("Matched by the engine").waitFor();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.waitForTimeout(500);
  // Only the inspector's own rows: the terminal under it is covered.
  shots.inspector = await crop((await inspector.boundingBox()).y, inspector);

  // The replay's verdict and the replayed chart under it, below the header.
  await page.goto(`${baseUrl}/replay`);
  await page
    .getByText(/Your browser replayed [\d,]+ engine commands/)
    .waitFor({ timeout: 120_000 });
  await page.waitForTimeout(1_000);
  shots.replay = await crop(
    (await page.getByRole("banner").boundingBox()).height,
    page.locator("body"),
  );

  await writeWebp(browser, shots, PHONE_WIDTHS, "-phone");
  await page.close();
}

/**
 * Runs in the page, on `root`. The lowest line (page px) between `top` and
 * `limit` that no row inside `root` crosses (`limit` itself if none does), and
 * the background colour behind the row that ends there. Rows sit back to back at
 * fractional offsets, so the candidates are the rows' own bottom edges.
 */
function rowBoundary(root, { top, limit, rows }) {
  const boxes = [];
  for (const el of root.querySelectorAll(rows)) {
    const b = el.getBoundingClientRect();
    // Not drawn: hidden elements, and 1 px screen-reader-only text.
    if (b.width < 2 || b.height < 2) continue;
    boxes.push({ el, top: b.top + window.scrollY, bottom: b.bottom + window.scrollY });
  }
  const crosses = (y) => boxes.some((b) => b.top < y - 0.5 && b.bottom > y + 0.5);
  const candidates = [limit, ...boxes.map((b) => b.bottom)]
    .filter((y) => y > top && y <= limit)
    .sort((a, b) => b - a);
  const y = candidates.find((line) => !crosses(line));
  if (y === undefined)
    throw new Error(`No row boundary between ${String(top)} and ${String(limit)}`);
  if (y === limit) return { y, color: "transparent" };
  // The outermost row ending on the line; the strip below takes its container's background.
  const last = boxes
    .filter((b) => Math.abs(b.bottom - y) < 0.5)
    .sort((a, b) => b.bottom - b.top - (a.bottom - a.top))[0];
  for (let node = last?.el.parentElement ?? root; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") return { y, color };
  }
  return { y, color: getComputedStyle(document.body).backgroundColor };
}

/**
 * Chrome encodes WebP itself, so no image library is needed: draw each
 * screenshot onto a canvas at the target width and export it.
 */
async function writeWebp(browser, shots, widths, suffix) {
  await mkdir(path.join(publicDir, "tour"), { recursive: true });
  const encoder = await browser.newPage();
  for (const [name, png] of Object.entries(shots)) {
    for (const width of widths) {
      const base64 = await encoder.evaluate(
        async ({ src, width }) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = Math.round((image.height * width) / image.width);
          const context = canvas.getContext("2d");
          context.imageSmoothingQuality = "high";
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          return canvas.toDataURL("image/webp", 0.86).split(",")[1];
        },
        { src: `data:image/png;base64,${png.toString("base64")}`, width },
      );
      await writeFile(
        path.join(publicDir, "tour", `${name}${suffix}-${String(width)}.webp`),
        Buffer.from(base64, "base64"),
      );
    }
  }
  await encoder.close();
}
