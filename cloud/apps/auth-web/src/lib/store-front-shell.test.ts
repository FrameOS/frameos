import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { storeCategories } from "./categories";
import {
  scenesLibraryUrl,
  storeFrontResponse,
  storeFrontTitle,
  storePageFor,
  withStoreFront,
} from "./store-front-shell";

const storeUrl = "https://scenes.frameos.net/";

// The shell as cloud-frontend builds it (build.mjs copies src/index.html as
// it is): the store front hooks its <title> and its empty #root, so both
// must be there exactly once.
const realShell = readFileSync(
  join(__dirname, "../../../../../cloud-frontend/src/index.html"),
  "utf8",
);

describe("store front shell", () => {
  it("finds the title and the empty root it replaces in the real shell", () => {
    expect(realShell.match(/<title>[^<]*<\/title>/g)).toHaveLength(1);
    expect(realShell.split('<div id="root"></div>')).toHaveLength(2);
  });

  it("gives the front its own title, description, canonical address and intro", () => {
    const html = withStoreFront(realShell, storeUrl, new URLSearchParams());
    expect(html).not.toContain("<title>FrameOS Cloud</title>");
    expect(html).toContain(`<title>${storeFrontTitle}</title>`);
    expect(html).toContain('<link rel="canonical" href="https://scenes.frameos.net/" />');
    expect(html).toContain('<meta property="og:url" content="https://scenes.frameos.net/" />');
    expect(html).toMatch(/<meta name="description" content="[^"]+" \/>/);
    expect(html).toContain('<div id="root"><main data-store-front-intro');
    // Every scene shelf is linked, by the address the SPA reads (?category=).
    for (const category of storeCategories.filter((entry) => entry.kind === "scene")) {
      expect(html).toContain(`href="https://scenes.frameos.net/?category=${category.slug}"`);
    }
    expect(html).toContain('href="https://scenes.frameos.net/?kind=layouts"');
    // Still the SPA's shell: its config and bundle are untouched.
    expect(html).toContain("//__FRAMEOS_CLOUD_APP_CONFIG__");
    expect(html).toContain('<script type="module" src="/frames-app/static/main.js"></script>');
  });

  it("names the shelf a link opens, and its canonical address keeps only that", () => {
    const page = storePageFor(storeUrl, new URLSearchParams("category=clocks&sort=new"));
    expect(page.title).toBe("Clocks & time | FrameOS scene store");
    expect(page.canonical).toBe("https://scenes.frameos.net/?category=clocks");
    const html = withStoreFront(realShell, storeUrl, new URLSearchParams("category=clocks"));
    expect(html).toContain("<title>Clocks &amp; time | FrameOS scene store</title>");
    expect(html).toContain("<h1>Clocks &amp; time</h1>");
  });

  it("treats an unknown shelf as the front, and the layouts as their own page", () => {
    expect(storePageFor(storeUrl, new URLSearchParams("category=nope")).title).toBe(storeFrontTitle);
    expect(storePageFor(storeUrl, new URLSearchParams("kind=layouts"))).toMatchObject({
      title: "Layouts | FrameOS scene store",
      canonical: "https://scenes.frameos.net/?kind=layouts",
    });
  });

  it("works where the store shares the cloud origin, at /store", () => {
    const html = withStoreFront(realShell, "https://cloud.example/store", new URLSearchParams());
    expect(html).toContain('<link rel="canonical" href="https://cloud.example/store" />');
    expect(html).toContain('href="https://cloud.example/store?category=photos"');
  });

  it("passes anything but an HTML 200 through untouched", async () => {
    const unavailable = new Response("not built", { status: 503 });
    expect(await storeFrontResponse(unavailable, storeUrl, new URLSearchParams())).toBe(unavailable);
    const shell = new Response(realShell, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
    const response = await storeFrontResponse(shell, storeUrl, new URLSearchParams());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain(storeFrontTitle);
  });

  it("sends a visitor who is signed in to the scenes library on the account origin, query and all", () => {
    expect(scenesLibraryUrl("https://cloud.frameos.net", new URLSearchParams())).toBe(
      "https://cloud.frameos.net/scenes",
    );
    expect(
      scenesLibraryUrl("https://cloud.frameos.net/", new URLSearchParams("category=clocks")),
    ).toBe("https://cloud.frameos.net/scenes?category=clocks");
    expect(scenesLibraryUrl("http://localhost:3000", new URLSearchParams("kind=layouts"))).toBe(
      "http://localhost:3000/scenes?kind=layouts",
    );
  });
});
