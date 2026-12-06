import { storeCategories } from "./categories";

// The store front (the scenes host's root, /store where the store shares the
// cloud origin) is a page of the frames SPA, so its first HTML response is the
// SPA's shell: "FrameOS Cloud" and an empty #root. A link preview, a search
// engine before it runs JavaScript, or a reader that never runs it saw nothing
// of the store. This gives that response the store's own title, description,
// OpenGraph tags and canonical address, and a short intro with the shelves
// inside #root, which the SPA replaces when it mounts (createRoot clears it).
// Only the store front gets it: every other page of the shell stays as it is.

export const storeFrontTitle = "FrameOS scene store: scenes for e-paper and LCD frames";

export const storeFrontDescription =
  "Calendars, photo frames, clocks, weather, dashboards and games for FrameOS frames. " +
  "Preview any scene in the browser, then install it on a Raspberry Pi or ESP32 frame.";

type StorePage = {
  title: string;
  heading: string;
  description: string;
  canonical: string;
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shelfUrl(storeUrl: string, query: Record<string, string>): string {
  const url = new URL(storeUrl);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** What the request's own address names: a shelf (`?category=`), the layouts (`?kind=layouts`), or the front. */
export function storePageFor(storeUrl: string, search: URLSearchParams): StorePage {
  const category = storeCategories.find((entry) => entry.slug === search.get("category"));
  if (category) {
    return {
      title: `${category.title} | FrameOS scene store`,
      heading: category.title,
      description: category.description,
      canonical: shelfUrl(storeUrl, { category: category.slug }),
    };
  }
  if (search.get("kind") === "layouts") {
    return {
      title: "Layouts | FrameOS scene store",
      heading: "Layouts",
      description:
        "Desktops, title bars and picture frames drawn around the scene a FrameOS frame shows.",
      canonical: shelfUrl(storeUrl, { kind: "layouts" }),
    };
  }
  return {
    title: storeFrontTitle,
    heading: "FrameOS scene store",
    description: storeFrontDescription,
    canonical: storeUrl,
  };
}

function headTags(page: StorePage): string {
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const canonical = escapeHtml(page.canonical);
  return [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<link rel="canonical" href="${canonical}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="FrameOS Scenes" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:url" content="${canonical}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
  ].join("\n    ");
}

function introHtml(storeUrl: string, page: StorePage): string {
  const shelves = storeCategories
    .filter((category) => category.kind === "scene")
    .map(
      (category) =>
        `<li><a href="${escapeHtml(shelfUrl(storeUrl, { category: category.slug }))}">${escapeHtml(category.title)}</a>: ` +
        `${escapeHtml(category.description)}</li>`,
    )
    .join("");
  const layouts = escapeHtml(shelfUrl(storeUrl, { kind: "layouts" }));
  return (
    `<main data-store-front-intro style="max-width:44rem;margin:0 auto;padding:2rem 1.25rem;font-family:system-ui,sans-serif;line-height:1.5">` +
    `<h1>${escapeHtml(page.heading)}</h1>` +
    `<p>${escapeHtml(page.description)}</p>` +
    `<p>The scenes install on FrameOS frames, Raspberry Pi and ESP32-S3 boards with e-paper or LCD screens: ` +
    `from FrameOS Cloud, from a self-hosted FrameOS backend, or from the Scene store on the frame itself. ` +
    `Open a scene to see what it needs, preview it live, fork it, or install it.</p>` +
    `<h2>Shelves</h2><ul>${shelves}</ul>` +
    `<p><a href="${layouts}">Layouts</a>: desktops, title bars and picture frames drawn around a scene.</p>` +
    `<p><a href="https://frameos.net/guide/scene-store">How the scene store works</a></p>` +
    `</main>`
  );
}

/**
 * The shell with the store front's head and intro. A shell without a
 * `<title>` gets the tags before `</head>`; one without an empty `#root`
 * keeps its body (the SPA still renders the store).
 */
export function withStoreFront(html: string, storeUrl: string, search: URLSearchParams): string {
  const page = storePageFor(storeUrl, search);
  const head = headTags(page);
  // Function replacers: a `$` in the text must not read as a replacement pattern.
  let out = /<title>[^<]*<\/title>/.test(html)
    ? html.replace(/<title>[^<]*<\/title>/, () => head)
    : html.replace("</head>", () => `    ${head}\n  </head>`);
  const intro = introHtml(storeUrl, page);
  out = out.replace('<div id="root"></div>', () => `<div id="root">${intro}</div>`);
  return out;
}

/**
 * Where the store front sends a visitor who is signed in: the scenes library,
 * on the account origin (the scenes host's root may be another host), with the
 * same query, so a shelf stays that shelf. The routes answer with a redirect
 * before any HTML. Left to the SPA (`CloudStoreFront`, still the fallback), a
 * signed-in visitor saw the intro above until the whole bundle had loaded,
 * and only then went.
 */
export function scenesLibraryUrl(accountBaseUrl: string, search: URLSearchParams): string {
  const url = new URL("/scenes", accountBaseUrl);
  url.search = search.toString();
  return url.toString();
}

/** The store front's answer: the shell's own response, its HTML given the store's head and intro. */
export async function storeFrontResponse(
  shell: Response,
  storeUrl: string,
  search: URLSearchParams,
): Promise<Response> {
  if (shell.status !== 200 || !(shell.headers.get("content-type") ?? "").includes("text/html")) {
    return shell;
  }
  const html = withStoreFront(await shell.text(), storeUrl, search);
  return new Response(html, { status: 200, headers: shell.headers });
}
