import { describe, expect, it } from "vitest";
import { webUrl } from "../../../../../../frontend/src/utils/webUrl";

describe("an address another server gave us", () => {
  it("is followed when it is a web page's", () => {
    expect(webUrl("https://cloud.frameos.net/login?a=b#c")).toBe("https://cloud.frameos.net/login?a=b#c");
    expect(webUrl("http://localhost:3000/oauth")).toBe("http://localhost:3000/oauth");
  });

  it("is nothing otherwise", () => {
    const others = ["javascript:alert(1)", " JavaScript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "blob:x", "/login", "", null, 7];
    for (const value of others) {
      expect(webUrl(value), String(value)).toBeNull();
    }
  });
});
