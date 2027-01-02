import path from "node:path";
import type { NextConfig } from "next";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_SERVER,
} from "next/constants";
import {
  assertDatabaseUrlConfigured,
  assertSharedSessionConfigured,
  getAccountBaseUrl,
  getCloudBaseUrl,
} from "./src/lib/env";
import { storeEmbedAncestors } from "./src/lib/store-embed";
import { flasherRootRewrite, playgroundRootRewrite } from "./src/lib/surfaces";

function assertRuntimeConfig(phase: string) {
  if (phase !== PHASE_DEVELOPMENT_SERVER && phase !== PHASE_PRODUCTION_SERVER) {
    return;
  }

  assertDatabaseUrlConfigured({ allowTestEnvironment: true });
  assertSharedSessionConfigured();
}

// Where the frameos-wasm runtime is served: public/frameos-wasm (the
// playground, the store's previews), the frames SPA's copy of it (rewritten
// there below) and the embedded editor's (scripts/copy-editor-assets.mjs).
const wasmRuntimePrefixes = [
  "/frameos-wasm",
  "/frames-app/frameos-wasm",
  "/frameos-editor/frameos-wasm",
];

function createNextConfig(phase: string): NextConfig {
  assertRuntimeConfig(phase);

  // The dev server needs general eval for hot reloading. Production grants
  // only WebAssembly compilation for the scene preview; it still blocks
  // JavaScript eval() and new Function(). 'unsafe-inline' stays because the
  // App Router streams the RSC payload via inline scripts; replacing it
  // requires nonce-based CSP middleware.
  const scriptSrc =
    phase === PHASE_DEVELOPMENT_SERVER
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
      : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";

  // The frames SPA opens a WebSocket to the frame hub. In production that is
  // the same origin (nginx proxies /api/frames/ws and /**/updates), which
  // 'self' already covers. In development the hub is a second process on its
  // own port, so it is a different origin and CSP refuses the connection —
  // the socket fails before the fleet UI can load, with no clue why unless
  // you notice the CSP violation. Allow the hub explicitly, in both its http
  // and ws forms (connect-src matches the scheme literally).
  //
  // Dev server only: headers() is evaluated at BUILD time, and production
  // bundles are built on a dev machine whose .env.local sets
  // FRAME_HUB_PUBLIC_URL to a LAN address — reading it here shipped that LAN
  // IP inside the production CSP header. Production needs no entry at all.
  const hubOrigin =
    phase === PHASE_DEVELOPMENT_SERVER
      ? process.env.FRAME_HUB_PUBLIC_URL?.trim().replace(/\/$/, "") ||
        "http://localhost:3100"
      : "";
  const hubConnectSrc = hubOrigin
    ? ` ${hubOrigin} ${hubOrigin.replace(/^http/, "ws")}`
    : "";

  // The flasher's own host asks the workspace's origin whether this browser
  // is signed in (app/api/flasher/account, cloud/docs/flasher.md "Inside
  // FrameOS Cloud"). In production that origin is https, which the policy
  // allows already; a dev server's is plain http on another host name when
  // the two hosts are tried locally, so it is named. Dev server only, for
  // the reason the hub's origin is.
  const flasherAsksOrigin =
    phase === PHASE_DEVELOPMENT_SERVER
      ? ` ${new URL(getAccountBaseUrl()).origin}`
      : "";

  // Forms are same-origin except the logout button, which posts to the cloud
  // origin from the scenes host too. That origin is a runtime fact
  // (FRAMEOS_CLOUD_APP_URL on the server) the build machine cannot know —
  // baking getCloudBaseUrl() here shipped `form-action http://localhost:3000`
  // to production, where it CSP-blocked logout on scenes.frameos.net. In
  // production allow https: targets (matching the frame-src posture); the
  // dev server, evaluated live with real env, keeps the exact origin.
  const formAction =
    phase === PHASE_DEVELOPMENT_SERVER
      ? `form-action 'self' ${new URL(getCloudBaseUrl()).origin}`
      : "form-action 'self' https:";

  // Cloudflare zone-injected RUM beacon; without this entry the browser
  // console fills with CSP violations on every prod page load.
  //
  // challenges.cloudflare.com is Turnstile (src/lib/turnstile.ts). Unlike the
  // beacon it is needed in development too — anyone running against real
  // Turnstile keys locally would otherwise get a widget that silently never
  // loads, and a signup button that never enables. frame-src already allows
  // https:, which covers the challenge iframe.
  const scriptSrcElem =
    phase === PHASE_DEVELOPMENT_SERVER
      ? " https://challenges.cloudflare.com"
      : " https://static.cloudflareinsights.com https://challenges.cloudflare.com";

  // Who may frame the store's embed mode (src/lib/store-embed.ts):
  // frameos.net's front page, and on the dev server any localhost port, so
  // the docs site's own dev server can show the cloud's.
  const embedAncestors = [
    ...storeEmbedAncestors,
    ...(phase === PHASE_DEVELOPMENT_SERVER ? ["http://localhost:*", "http://127.0.0.1:*"] : []),
  ].join(" ");
  const contentSecurityPolicy = (frameAncestors: string) =>
    [
      "default-src 'self'",
      "base-uri 'self'",
      `connect-src 'self' https:${hubConnectSrc}${flasherAsksOrigin}`,
      "font-src 'self' data:",
      formAction,
      `frame-ancestors ${frameAncestors}`,
      // 'self' for the embedded scene editor; http(s) so the account pages
      // can open a linked FrameOS backend (user-chosen origin) in a frame.
      "frame-src 'self' https: http:",
      "img-src 'self' data: https:",
      // The preview's frameos.audio (frameos/wasm/src/sound.ts): a stream
      // from any https station, and a file of the preview's own assets as a
      // blob: URL. An http stream never plays on an https page anyway.
      "media-src 'self' blob: https:",
      "object-src 'none'",
      `${scriptSrc}${scriptSrcElem}`,
      "style-src 'self' 'unsafe-inline'",
    ].join("; ");

  return {
    // Production deploys ship .next/standalone as a self-contained bundle
    // (see cloud/docs/deployment.md). Trace from the monorepo root so pnpm
    // workspace dependencies resolve into the bundle.
    output: "standalone",
    outputFileTracingRoot: path.join(__dirname, "../../.."),
    // sharp's addon finds libvips through an rpath, which the tracer cannot
    // see: without this the bundle has sharp and no libvips, sharp does not
    // load, and photo uploads get no thumbnail (src/lib/photos/thumbnail.ts).
    // deploy.sh refuses a stage whose sharp cannot load.
    outputFileTracingIncludes: {
      "/api/photos/upload": [
        "../../../node_modules/.pnpm/@img+sharp-libvips-*/node_modules/@img/sharp-libvips-*/lib/**/*",
      ],
    },
    // Store pages whose slug was corrected by hand: the old link (on frames'
    // installed copies too, their `origin.href`) keeps working.
    async redirects() {
      return [{ source: "/s/webcam-rstp", destination: "/s/webcam-rtsp", permanent: true }];
    },
    async rewrites() {
      return {
        // The playground host's root, on the mark proxy.ts gives it
        // (src/lib/surfaces.ts). beforeFiles: ahead of app/route.ts, which
        // is the root everywhere else.
        beforeFiles: [playgroundRootRewrite, flasherRootRewrite],
        // The frames SPA (cloud-frontend) resolves root-absolute assets
        // through assets_base_path, so it asks for the preview runtime at
        // /frames-app/frameos-wasm/*. Its build copies frontend/public into
        // public/frames-app, which only carries a wasm bundle on a dev
        // machine that ran build_wasm.sh — in CI and production that
        // directory is empty and every preview worker 404s ("Live preview
        // worker failed to load"). The release-pinned runtime that
        // scripts/copy-wasm-assets.mjs installs into public/frameos-wasm is
        // the one copy that always exists, so serve it there too. afterFiles:
        // a real file under public/frames-app/frameos-wasm (a local build)
        // still wins, exactly as before.
        afterFiles: [
          {
            source: "/frames-app/frameos-wasm/:path*",
            destination: "/frameos-wasm/:path*",
          },
        ],
      };
    },
    async headers() {
      const noStoreHeader = {
        key: "Cache-Control",
        value: "no-store, max-age=0",
      };

      return [
        {
          headers: [
            {
              key: "Content-Security-Policy",
              value: contentSecurityPolicy("'none'"),
            },
            {
              // Location for our own pages and same-origin frames (the
              // embedded editor): "Use my location" fills a scene's latitude
              // and longitude (frontend/src/utils/geolocation.ts). With
              // geolocation=() the browser refused before asking anyone.
              // The microphone for the same pages: the scene preview and the
              // playground record a scene's frameos.record from it, into the
              // preview's own folder in the browser (docs/audio.md "Recording
              // in the browser"). The browser still asks the person first.
              key: "Permissions-Policy",
              value:
                "camera=(), microphone=(self), geolocation=(self), payment=()",
            },
            {
              key: "Referrer-Policy",
              value: "strict-origin-when-cross-origin",
            },
            {
              key: "Strict-Transport-Security",
              value: "max-age=63072000; includeSubDomains; preload",
            },
            {
              key: "X-Content-Type-Options",
              value: "nosniff",
            },
            {
              key: "X-Frame-Options",
              value: "DENY",
            },
          ],
          source: "/(.*)",
        },
        {
          // The embedded scene editor (static frameos-editor bundle) runs in
          // an iframe on our own scene pages — allow same-origin framing for
          // it only. Later rules override the catch-all's headers.
          headers: [
            {
              key: "Content-Security-Policy",
              value: contentSecurityPolicy("'self'"),
            },
            {
              key: "X-Frame-Options",
              value: "SAMEORIGIN",
            },
          ],
          source: "/frameos-editor/:path*",
        },
        {
          // The store's embed mode (src/lib/store-embed.ts): a public
          // scene's workspace on frameos.net's front page. Only a scene page
          // asked for with ?embed=1 may be framed, and only by those pages;
          // the page refuses the mode for anything but a public, active
          // scene. X-Frame-Options cannot name another origin; browsers
          // ignore it when the CSP has frame-ancestors, so the catch-all's
          // DENY becomes SAMEORIGIN only to stop saying what is not so.
          has: [{ key: "embed", type: "query", value: "1" }],
          headers: [
            {
              key: "Content-Security-Policy",
              value: contentSecurityPolicy(embedAncestors),
            },
            {
              key: "X-Frame-Options",
              value: "SAMEORIGIN",
            },
          ],
          source: "/s/:slug",
        },
        {
          // A virtual frame's view link (docs/cloud-frames.md "Virtual
          // frames"): the address is the credential, so it must never ride a
          // Referer anywhere, and nothing should index it. A rule here
          // because a headers() rule overrides what the handler set, and the
          // catch-all above says strict-origin-when-cross-origin.
          headers: [
            {
              key: "Referrer-Policy",
              value: "no-referrer",
            },
            {
              key: "X-Robots-Tag",
              value: "noindex, nofollow",
            },
          ],
          source: "/v/:path*",
        },
        {
          // The editor html references hashed assets; keeping the html itself
          // uncached means a redeployed bundle is picked up immediately.
          headers: [noStoreHeader],
          source: "/frameos-editor/index.html",
        },
        {
          // Un-hashed frames-app files (images copied from frontend/public):
          // no-cache forces revalidation while the ETag keeps repeat loads
          // as cheap 304s. (Cloudflare's Browser Cache TTL rewrites this to
          // max-age=14400 unless the zone is set to respect origin headers.)
          headers: [
            {
              key: "Cache-Control",
              value: "no-cache",
            },
          ],
          source: "/frames-app/:path*",
        },
        {
          // The entry bundle is content-hashed (cloud-frontend/build.mjs):
          // the no-store shell references new names each deploy, so these
          // can be cached forever — which also sidesteps Cloudflare
          // rewriting weaker origin cache-control headers.
          headers: [
            {
              key: "Cache-Control",
              value: "public, max-age=31536000, immutable",
            },
          ],
          source: "/frames-app/static/:path*",
        },
        // The frameos-wasm runtime, wherever it is served (the playground and
        // the store's previews, the frames SPA, the embedded editor): the
        // worker imports ./frameos.js and that loads ./frameos.wasm, three
        // un-versioned names that must come from one release. Cloudflare
        // rewrote the .js files' no-cache to max-age=14400 and left the
        // .wasm at max-age=0, so for four hours after a release a browser
        // that had run the playground paired the old glue with the new wasm
        // ("LinkError: WebAssembly.instantiate(): Import #… __syscall_rmdir:
        // function import requires a callable", 2026-11-19). no-store is the
        // one value Cloudflare passes through on a .js; the wasm (5 MB, not a
        // Cloudflare-cached type) keeps revalidating as a cheap 304.
        ...wasmRuntimePrefixes.flatMap((prefix) => [
          {
            headers: [noStoreHeader],
            source: `${prefix}/:file(.*\\.js)`,
          },
          {
            headers: [{ key: "Cache-Control", value: "no-cache" }],
            source: `${prefix}/:file(.*\\.wasm)`,
          },
        ]),
        {
          headers: [noStoreHeader],
          source: "/account/:path*",
        },
        {
          headers: [noStoreHeader],
          source: "/device/:path*",
        },
        {
          headers: [noStoreHeader],
          source: "/invite/:path*",
        },
        {
          headers: [noStoreHeader],
          source: "/admin/:path*",
        },
        {
          // Every API response is no-store — most routes are session-scoped
          // and a static rule cannot tell them apart — EXCEPT the store's
          // /api/store/ subtree, whose public reads are meant to sit at the
          // edge (the immutable ?v= preview, scenes.json's five minutes, the
          // CDN redirect). A headers() rule overrides whatever a handler set,
          // so exempting the subtree is the only way to let those routes
          // decide; in exchange every store route states its own policy,
          // refusals included, via src/lib/store-cache.ts storeRoute
          // (default no-store). Negative lookahead: path-to-regexp accepts a
          // custom pattern for the segment.
          headers: [noStoreHeader],
          source: "/api/:path((?!store/).*)",
        },
      ];
    },
    transpilePackages: [
      "@frameos-cloud/auth-client",
      "@frameos-cloud/db",
      "@frameos-cloud/mcp",
      "@frameos-cloud/scene-convert",
    ],
  };
}

export default createNextConfig;
