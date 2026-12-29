import { pathToFileURL } from "node:url";
import type { Page } from "playwright";

export async function withFirefoxPage<T>(viewport: { width: number; height: number }, deviceScaleFactor: number,
  capture: (page: Page) => Promise<T>): Promise<T> {
  const { firefox } = await import("playwright");
  const browser = await firefox.launch({ headless: true });
  try {
    return await capture(await browser.newPage({ viewport, deviceScaleFactor }));
  } finally {
    await browser.close();
  }
}

export async function renderSvgPng(options: {
  htmlPath: string; pngPath: string; width: number; height: number; deviceScaleFactor: number;
  fonts: string[]; validate?: (page: Page) => Promise<void>; offline?: boolean;
}) {
  const { width, height } = options;
  await withFirefoxPage({ width, height }, options.deviceScaleFactor, async page => {
    if (options.offline) await page.route(/^https?:\/\//, route => route.abort());
    await page.goto(pathToFileURL(options.htmlPath).href, { waitUntil: "load", timeout: 15_000 });
    // fonts.ready also resolves when a face fails. Check each embedded face.
    const missing = await page.evaluate(async specs => {
      await Promise.all(specs.map(spec => document.fonts.load(spec)));
      await document.fonts.ready;
      return specs.filter(spec => !document.fonts.check(spec));
    }, options.fonts);
    if (missing.length) throw new Error(`Fonts failed to load: ${missing.join(", ")}`);
    await options.validate?.(page);
    await page.screenshot({ path: options.pngPath, omitBackground: false, clip: { x: 0, y: 0, width, height }, timeout: 30_000 });
  });
}
