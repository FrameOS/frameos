import { describe, expect, it } from "vitest";
import { browserVideoUrl, fitRect, videoMime } from "frameos-wasm";

// The page's video (docs/video.md "The browser").
describe("the preview's video", () => {
  it("fits the picture in its box", () => {
    expect(fitRect("contain", 1600, 900, 800, 480)).toEqual([0, 15, 800, 450]);
    expect(fitRect("cover", 1600, 900, 800, 480)).toEqual([-26, 0, 853, 480]);
    expect(fitRect("fill", 1600, 900, 800, 480)).toEqual([0, 0, 800, 480]);
  });

  it("reads archive.org at the address that lets a page on http read it", () => {
    expect(browserVideoUrl("https://archive.org/download/a/b%20c.mp4")).toBe("https://s3.us.archive.org/a/b%20c.mp4");
    expect(browserVideoUrl("https://archive.org/download/a/b%20c.mp4", true)).toBe("");
    expect(browserVideoUrl("https://example.com/a.mp4", true)).toBe("https://example.com/a.mp4");
    expect(browserVideoUrl("https://example.com/download/a.mp4")).toBe("https://example.com/download/a.mp4");
    expect(videoMime("videos/A.MOV")).toBe("video/mp4");
  });
});
