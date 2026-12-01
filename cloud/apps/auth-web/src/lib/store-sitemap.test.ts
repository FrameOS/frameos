import { afterEach, describe, expect, it } from "vitest";
import { sitemapXml, storeRobotsTxt } from "./store-sitemap";

const originalScenesUrl = process.env.FRAMEOS_SCENES_APP_URL;

afterEach(() => {
  if (originalScenesUrl) {
    process.env.FRAMEOS_SCENES_APP_URL = originalScenesUrl;
  } else {
    delete process.env.FRAMEOS_SCENES_APP_URL;
  }
});

describe("store sitemap", () => {
  it("writes each address once, its date when it has one, escaped", () => {
    const xml = sitemapXml([
      { loc: "https://scenes.frameos.net/" },
      { loc: "https://scenes.frameos.net/?category=clocks&x=1" },
      { loc: "https://scenes.frameos.net/s/calendar", lastmod: new Date("2026-11-28T02:05:41.085Z") },
    ]);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
    expect(xml).toContain("<url><loc>https://scenes.frameos.net/</loc></url>");
    expect(xml).toContain("<loc>https://scenes.frameos.net/?category=clocks&amp;x=1</loc>");
    expect(xml).toContain(
      "<url><loc>https://scenes.frameos.net/s/calendar</loc><lastmod>2026-11-28T02:05:41.085Z</lastmod></url>",
    );
    expect(xml.trimEnd().endsWith("</urlset>")).toBe(true);
  });

  it("names the scenes host's sitemap in robots.txt", () => {
    process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.frameos.net";
    const robots = storeRobotsTxt();
    expect(robots).toContain("User-agent: *");
    expect(robots).toContain("Sitemap: https://scenes.frameos.net/sitemap.xml");
    expect(robots).not.toMatch(/Disallow: \/api/);
  });
});
