import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_SERVER,
} from "next/constants";
import { describe, expect, it, vi } from "vitest";
import createNextConfig from "../../next.config";

async function contentSecurityPolicy(phase: string) {
  const config = createNextConfig(phase);
  const rules = await config.headers?.();
  const catchAll = rules?.find((rule) => rule.source === "/(.*)");
  return catchAll?.headers.find(
    (header) => header.key === "Content-Security-Policy",
  )?.value;
}

describe("API cache headers", () => {
  it("stamps no-store on the API surface but leaves /api/store/ to its routes", async () => {
    // A headers() rule overrides whatever a route handler set, so the
    // blanket no-store used to make the store's deliberate edge caching (the
    // immutable ?v= preview, scenes.json's five minutes) a no-op in
    // production. The store subtree is exempt; storeRoute (store-cache.ts)
    // then makes every route there — refusals included — state its own
    // policy, so nothing under it is left without a Cache-Control.
    const config = createNextConfig(PHASE_PRODUCTION_SERVER);
    const rules = (await config.headers?.()) ?? [];
    const apiRule = rules.find(
      (rule) =>
        rule.source.startsWith("/api/") &&
        rule.headers.some((header) => header.key === "Cache-Control"),
    );
    expect(apiRule).toBeTruthy();
    // Compile the source exactly as Next does and probe the paths that matter.
    // @ts-expect-error -- Next ships this vendored dependency without types.
    const { pathToRegexp } = (await import("next/dist/compiled/path-to-regexp")) as {
      pathToRegexp: (source: string) => RegExp;
    };
    const matcher = pathToRegexp(apiRule!.source);
    for (const covered of [
      "/api/frames/1/settings",
      "/api/account/scenes",
      "/api/store", // no trailing slash: not a store read
      "/api/storefront/anything",
    ]) {
      expect(matcher.test(covered), `${covered} should be no-store`).toBe(true);
    }
    for (const exempt of [
      "/api/store/browse",
      "/api/store/repository.json",
      "/api/store/2026.8.0/repository.json",
      "/api/store/scenes/abc/image",
      "/api/store/scenes/abc/images/def",
      "/api/store/scenes/abc/scenes.json",
      "/api/store/scenes/abc/download",
      "/api/store/account/repository.json",
    ]) {
      expect(matcher.test(exempt), `${exempt} decides its own caching`).toBe(false);
    }
  });
});

describe("a virtual frame's view link", () => {
  it("never rides a Referer and is not indexed", async () => {
    // The address holds the link's secret (/v/vf_…). The catch-all's
    // strict-origin-when-cross-origin would still send it to our own origin;
    // this rule comes after it, and a later rule wins.
    const config = createNextConfig(PHASE_PRODUCTION_SERVER);
    const rules = (await config.headers?.()) ?? [];
    const catchAllIndex = rules.findIndex((rule) => rule.source === "/(.*)");
    const viewIndex = rules.findIndex((rule) => rule.source === "/v/:path*");
    expect(viewIndex).toBeGreaterThan(catchAllIndex);
    const headers = Object.fromEntries(rules[viewIndex]!.headers.map((header) => [header.key, header.value]));
    expect(headers).toEqual({ "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" });
    // @ts-expect-error -- Next ships this vendored dependency without types.
    const { pathToRegexp } = (await import("next/dist/compiled/path-to-regexp")) as {
      pathToRegexp: (source: string) => RegExp;
    };
    const matcher = pathToRegexp(rules[viewIndex]!.source);
    for (const covered of ["/v/vf_abc", "/v/vf_abc/image", "/v/vf_abc/status"]) {
      expect(matcher.test(covered), covered).toBe(true);
    }
    expect(matcher.test("/verify-email")).toBe(false);
  });
});

describe("frames SPA asset rewrites", () => {
  it("serves the release wasm runtime under the SPA's assets base path", async () => {
    // cloud-frontend asks for /frames-app/frameos-wasm/preview-worker.js
    // (assets_base_path), but only public/frameos-wasm is guaranteed to hold
    // a runtime: public/frames-app is a copy of frontend/public, which has
    // no wasm bundle unless build_wasm.sh ran on that machine. Production
    // shipped without it and every live preview failed to load its worker.
    const config = createNextConfig(PHASE_PRODUCTION_SERVER);
    const rewrites = await config.rewrites?.();
    expect(rewrites).toBeTruthy();
    expect(Array.isArray(rewrites)).toBe(false);
    const { afterFiles } = rewrites as { afterFiles: { source: string; destination: string }[] };
    const wasmRewrite = afterFiles.find((rule) => rule.source.startsWith("/frames-app/frameos-wasm/"));
    expect(wasmRewrite).toEqual({
      source: "/frames-app/frameos-wasm/:path*",
      destination: "/frameos-wasm/:path*",
    });
    // @ts-expect-error -- Next ships this vendored dependency without types.
    const { pathToRegexp } = (await import("next/dist/compiled/path-to-regexp")) as {
      pathToRegexp: (source: string) => RegExp;
    };
    const matcher = pathToRegexp(wasmRewrite!.source);
    for (const asset of ["preview-worker.js", "frameos.js", "frameos.wasm"]) {
      expect(matcher.test(`/frames-app/frameos-wasm/${asset}`), asset).toBe(true);
    }
    // Only the runtime is redirected; the SPA's own bundle stays where it is.
    expect(matcher.test("/frames-app/static/main.js")).toBe(false);
  });
});

describe("Next.js security headers", () => {
  it("allows WebAssembly compilation without general eval in production", async () => {
    const policy = await contentSecurityPolicy(PHASE_PRODUCTION_SERVER);

    expect(policy).toContain(
      "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    );
    expect(policy).not.toContain(" 'unsafe-eval'");
  });

  it("keeps general eval available to the development server", async () => {
    const policy = await contentSecurityPolicy(PHASE_DEVELOPMENT_SERVER);

    expect(policy).toContain(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    );
  });

  it("keeps the build machine's dev env out of the production CSP", async () => {
    // headers() runs at BUILD time, on a dev machine whose .env.local points
    // FRAME_HUB_PUBLIC_URL at a LAN IP — that IP (and a localhost
    // form-action from getCloudBaseUrl) shipped inside the prod CSP once.
    vi.stubEnv("FRAME_HUB_PUBLIC_URL", "http://10.4.0.47:3100");
    try {
      const policy = await contentSecurityPolicy(PHASE_PRODUCTION_SERVER);

      expect(policy).toContain("connect-src 'self' https:;");
      expect(policy).not.toContain("10.4.0.47");
      // The logout form posts to the cloud origin from the scenes host — a
      // runtime fact the build cannot know, so production allows https:.
      expect(policy).toContain("form-action 'self' https:");
      expect(policy).not.toContain("localhost");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets the dev server's flasher ask the workspace's origin who is signed in", async () => {
    // Two host names tried on a dev server are plain http, which `https:`
    // does not cover (cloud/docs/flasher.md "Inside FrameOS Cloud").
    vi.stubEnv("FRAMEOS_CLOUD_APP_URL", "http://cloud.frameos.test:3200");
    vi.stubEnv("FRAMEOS_ACCOUNT_APP_URL", "");
    try {
      expect(await contentSecurityPolicy(PHASE_DEVELOPMENT_SERVER)).toMatch(
        /connect-src 'self' https:[^;]* http:\/\/cloud\.frameos\.test:3200;/,
      );
      // Production's is https already, and the build's env names nothing.
      expect(await contentSecurityPolicy(PHASE_PRODUCTION_SERVER)).toContain("connect-src 'self' https:;");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets the preview play https streams and its own files", async () => {
    // frameos.audio in the preview plays a station's https stream and the
    // preview's assets as blob: URLs (frameos/wasm/src/sound.ts).
    for (const phase of [PHASE_PRODUCTION_SERVER, PHASE_DEVELOPMENT_SERVER]) {
      const policy = await contentSecurityPolicy(phase);
      expect(policy).toContain("media-src 'self' blob: https:;");
    }
  });

  it("lets our own pages ask for the microphone and the location, and nothing else", async () => {
    // The preview and the playground record frameos.record from the page's
    // microphone, into the preview's folder in the browser (docs/audio.md
    // "Recording in the browser"); "Use my location" fills a scene's place.
    // Neither for a page that frames ours: the camera and payments for none.
    const config = createNextConfig(PHASE_PRODUCTION_SERVER);
    const rules = (await config.headers?.()) ?? [];
    const catchAll = rules.find((rule) => rule.source === "/(.*)");
    const policy = catchAll?.headers.find((header) => header.key === "Permissions-Policy")?.value;
    expect(policy).toBe("camera=(), microphone=(self), geolocation=(self), payment=()");
  });

  it("allows the dev hub's second port in the development CSP", async () => {
    const policy = await contentSecurityPolicy(PHASE_DEVELOPMENT_SERVER);

    expect(policy).toContain("http://localhost:3100 ws://localhost:3100");
  });

  it("allows the Cloudflare RUM beacon in production only", async () => {
    const production = await contentSecurityPolicy(PHASE_PRODUCTION_SERVER);
    const development = await contentSecurityPolicy(PHASE_DEVELOPMENT_SERVER);

    expect(production).toContain(
      "'wasm-unsafe-eval' https://static.cloudflareinsights.com",
    );
    expect(development).not.toContain("cloudflareinsights");
  });

  it("allows the Turnstile script in both phases", async () => {
    // Unlike the RUM beacon this one has to work in development too: with it
    // missing, a developer running against real Turnstile keys gets a widget
    // that never loads and a submit button that never enables, with nothing
    // but a CSP violation in the console to say why.
    for (const phase of [PHASE_PRODUCTION_SERVER, PHASE_DEVELOPMENT_SERVER]) {
      const policy = await contentSecurityPolicy(phase);
      expect(policy).toContain("https://challenges.cloudflare.com");
    }
  });
});

describe("the store's embed mode", () => {
  async function embedRule(phase: string) {
    const rules = (await createNextConfig(phase).headers?.()) ?? [];
    const catchAllIndex = rules.findIndex((rule) => rule.source === "/(.*)");
    const index = rules.findIndex((rule) => rule.source === "/s/:slug");
    return { catchAllIndex, index, rule: rules[index] };
  }

  it("lets frameos.net, and nothing else, frame a scene page asked for with ?embed=1", async () => {
    const { catchAllIndex, index, rule } = await embedRule(PHASE_PRODUCTION_SERVER);
    // After the catch-all, whose frame-ancestors 'none' it replaces: a later rule wins.
    expect(index).toBeGreaterThan(catchAllIndex);
    expect(rule!.has).toEqual([{ key: "embed", type: "query", value: "1" }]);
    const headers = Object.fromEntries(rule!.headers.map((header) => [header.key, header.value]));
    expect(headers["Content-Security-Policy"]).toContain(
      "frame-ancestors https://frameos.net https://www.frameos.net;",
    );
    expect(headers["Content-Security-Policy"]).not.toContain("localhost");
    expect(headers["X-Frame-Options"]).toBe("SAMEORIGIN");
    // Every other page keeps refusing to be framed.
    expect(await contentSecurityPolicy(PHASE_PRODUCTION_SERVER)).toContain("frame-ancestors 'none'");
  });

  it("lets a localhost page frame it on the dev server, for the docs site's own", async () => {
    const { rule } = await embedRule(PHASE_DEVELOPMENT_SERVER);
    const policy = rule!.headers.find((header) => header.key === "Content-Security-Policy")!.value;
    expect(policy).toContain("frame-ancestors https://frameos.net https://www.frameos.net http://localhost:* http://127.0.0.1:*;");
  });
});

describe("the frameos-wasm runtime's cache headers", () => {
  it("never lets a browser keep one release's glue beside another's wasm", async () => {
    // The worker imports ./frameos.js, which loads ./frameos.wasm: three
    // un-versioned names. Cloudflare rewrote the .js files' no-cache to
    // max-age=14400 and left the .wasm at max-age=0, so after a release the
    // playground paired the old glue with the new wasm (LinkError,
    // __syscall_rmdir, 2026-11-19). no-store is what Cloudflare passes
    // through on a .js. Next applies every matching rule and a later one
    // wins, so the last Cache-Control that matches is the one served.
    const config = createNextConfig(PHASE_PRODUCTION_SERVER);
    const rules = (await config.headers?.()) ?? [];
    // @ts-expect-error -- Next ships this vendored dependency without types.
    const { pathToRegexp } = (await import("next/dist/compiled/path-to-regexp")) as {
      pathToRegexp: (source: string) => RegExp;
    };
    const cacheControl = (path: string) =>
      rules
        .filter((rule) => pathToRegexp(rule.source).test(path))
        .flatMap((rule) => rule.headers.filter((header) => header.key === "Cache-Control"))
        .at(-1)?.value;
    for (const prefix of ["/frameos-wasm", "/frames-app/frameos-wasm", "/frameos-editor/frameos-wasm"]) {
      expect(cacheControl(`${prefix}/preview-worker.js`), prefix).toBe("no-store, max-age=0");
      expect(cacheControl(`${prefix}/frameos.js`), prefix).toBe("no-store, max-age=0");
      expect(cacheControl(`${prefix}/frameos.wasm`), prefix).toBe("no-cache");
    }
    // The frames SPA's hashed bundle stays immutable.
    expect(cacheControl("/frames-app/static/main-abc123.js")).toBe("public, max-age=31536000, immutable");
  });
});
