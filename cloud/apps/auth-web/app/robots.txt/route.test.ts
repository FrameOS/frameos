import { afterEach, describe, expect, it } from "vitest";
import { dynamic, GET } from "./route";

const originalScenesUrl = process.env.FRAMEOS_SCENES_APP_URL;

afterEach(() => {
  if (originalScenesUrl) {
    process.env.FRAMEOS_SCENES_APP_URL = originalScenesUrl;
  } else {
    delete process.env.FRAMEOS_SCENES_APP_URL;
  }
});

describe("robots.txt route", () => {
  // Prerendered at build, it named http://localhost:3000/sitemap.xml in production.
  it("is answered per request, not prerendered at build", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("names the configured scenes host's sitemap", async () => {
    process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.frameos.net";
    const body = await GET().text();
    expect(body).toContain("Sitemap: https://scenes.frameos.net/sitemap.xml");
  });
});
