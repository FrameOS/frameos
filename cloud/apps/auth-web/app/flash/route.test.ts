import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readFile = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({ readFile, default: { readFile } }));

import { GET } from "./route";

const saved = process.env.FRAMEOS_CLOUD_APP_URL;

beforeEach(() => {
  readFile.mockReset();
});

afterEach(() => {
  if (saved) {
    process.env.FRAMEOS_CLOUD_APP_URL = saved;
  } else {
    delete process.env.FRAMEOS_CLOUD_APP_URL;
  }
});

// The flasher's shell (cloud/docs/flasher.md "A frame for a FrameOS Cloud
// account"): the one thing written into it is where this deployment's
// FrameOS Cloud is, the same for every visitor.
describe("GET /flash", () => {
  it("tells the page where its cloud is, and nothing of who asks", async () => {
    process.env.FRAMEOS_CLOUD_APP_URL = "https://cloud.frameos.net";
    readFile.mockResolvedValue("<html><head><title>Flash</title></head><body></body></html>");
    const response = await GET();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(
      '<html><head><title>Flash</title><script>window.FRAMEOS_FLASHER_CLOUD={"url":"https://cloud.frameos.net"}</script></head><body></body></html>',
    );
  });

  it("says so when the page was never built", async () => {
    readFile.mockRejectedValue(new Error("ENOENT"));
    const response = await GET();
    expect(response.status).toBe(503);
  });
});
