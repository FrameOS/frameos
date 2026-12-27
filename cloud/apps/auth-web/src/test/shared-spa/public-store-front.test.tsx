// @vitest-environment jsdom
// The signed-out scene store (the cloud's /store, the scenes host's root):
// the shared SPA's PublicStoreFront, which must read the public store index
// and nothing account-scoped — a 401 there would send the visitor to /login.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiFetchMock = vi.hoisted(() => vi.fn<(input: string) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", () => ({
  apiFetch: (input: string) => apiFetchMock(input),
  hasNoBackend: () => false,
  logApiError: () => undefined,
}));

import { initKea } from "../../../../../../frontend/src/initKea";
import { PublicStoreFront } from "../../../../../../frontend/src/scenes/store/PublicStoreFront";

type CloudTestWindow = Window & {
  FRAMEOS_APP_CONFIG?: Record<string, unknown>;
};
const testWindow = window as CloudTestWindow;

const repository = {
  name: "FrameOS Cloud store",
  description: "Scenes",
  templates: [
    {
      author: "Marius",
      authorBadge: "staff",
      authorUrl: "https://scenes.example/publishers/33333333-3333-4333-8333-333333333333",
      category: "weather",
      description: "A big clock",
      id: "big-clock",
      name: "Big clock",
      sceneId: "11111111-1111-4111-8111-111111111111",
      tags: ["clock", "e-ink"],
      url: "https://scenes.example/s/big-clock",
      version: "3",
      zip: "./scenes/big-clock/download",
    },
    {
      author: "Marius",
      category: "photos",
      description: "A slideshow",
      id: "slideshow",
      name: "Slideshow",
      sceneId: "22222222-2222-4222-8222-222222222222",
      tags: ["photos"],
      url: "https://scenes.example/s/slideshow",
      version: "1",
      zip: "./scenes/slideshow/download",
    },
  ],
};

beforeEach(() => {
  testWindow.FRAMEOS_APP_CONFIG = {
    cloudMode: true,
    cloud_signed_in: false,
    cloud_login_url: "https://cloud.example/login",
    ingress_path: "",
    route_base_path: "/frames",
  };
  window.history.replaceState({}, "", "/store");
  document.body.innerHTML = '<div id="popper"></div><div id="root"></div>';
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (url) => {
    if (url.startsWith("/api/store/repository.json")) {
      return Response.json(repository);
    }
    throw new Error(`unexpected request: ${url}`);
  });
  initKea({ memoryRouter: true });
});

afterEach(() => {
  cleanup();
  delete testWindow.FRAMEOS_APP_CONFIG;
});

describe("the signed-out store front", () => {
  it("renders the store from the public index alone, with a way to sign in", async () => {
    render(<PublicStoreFront />);

    expect(screen.getByRole("heading", { name: "Public scene store" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      "https://cloud.example/login",
    );
    await waitFor(() => expect(document.querySelector('[data-shelf="weather"]')).toBeTruthy());
    const shelf = within(document.querySelector<HTMLElement>('[data-shelf="weather"]')!);
    expect(shelf.getByText("Big clock")).toBeTruthy();
    // The newest scenes of every category together, above the shelves.
    const latest = document.querySelector<HTMLElement>("[data-store-latest]")!;
    expect(within(latest).getByRole("heading", { name: "Latest" })).toBeTruthy();
    expect(within(latest).getByText("Big clock")).toBeTruthy();
    expect(within(latest).getByText("Slideshow")).toBeTruthy();
    expect(latest.nextElementSibling?.hasAttribute("data-shelf")).toBe(true);
    // The tile is the scene's own page, on this origin (in development that
    // is the dev server; in production the cloud host forwards /s/* to the
    // scenes host), whatever host the index names.
    expect(shelf.getByText("Big clock").closest("a")?.getAttribute("href")).toBe("/s/big-clock");
    // The publisher's name opens their page, on this origin too, with the
    // mark they wear beside it. It is a link of its own, not the tile's.
    const publisher = shelf.getByRole("link", { name: "Marius" });
    expect(publisher.getAttribute("href")).toBe("/publishers/33333333-3333-4333-8333-333333333333");
    expect(publisher.parentElement?.closest("a")).toBeNull();
    expect(shelf.getAllByRole("img", { name: "FrameOS staff" })).toHaveLength(1);
    // Categories as a row of pills.
    const categories = screen.getByRole("navigation", { name: "Categories" });
    expect(within(categories).getByRole("link", { name: /Weather/ })).toBeTruthy();
    expect(within(categories).getByRole("link", { name: /All scenes/ })).toBeTruthy();
    // Tags are not shown anywhere any more.
    expect(screen.queryByText("e-ink")).toBeNull();
    // Only the public index was asked for.
    for (const [url] of apiFetchMock.mock.calls) {
      expect(url.startsWith("/api/store/repository.json")).toBe(true);
    }
    // No workspace around it.
    expect(document.querySelector("aside.workspace-sidebar")).toBeNull();
  });

  it("shows more of the latest scenes when asked, and none while searching", async () => {
    apiFetchMock.mockImplementation(async () =>
      Response.json({
        ...repository,
        templates: Array.from({ length: 14 }, (_, index) => ({
          ...repository.templates[index % 2],
          created: new Date(Date.UTC(2026, 9, index + 1)).toISOString(),
          id: `scene-${index}`,
          name: `Scene ${index}`,
          sceneId: `scene-${index}`,
        })),
      }),
    );
    render(<PublicStoreFront />);
    await waitFor(() => expect(document.querySelector("[data-store-latest]")).toBeTruthy());
    const titles = () =>
      [...document.querySelectorAll("[data-store-latest] h3")].map((title) => title.textContent);
    expect(titles()).toHaveLength(12);
    expect(titles()[0]).toBe("Scene 13");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(titles()).toHaveLength(14);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("Search scenes..."), { target: { value: "Scene 1" } });
    await waitFor(() => expect(document.querySelector("[data-store-latest]")).toBeNull());
    expect(document.querySelector("[data-shelf]")).toBeTruthy();
  });
});
