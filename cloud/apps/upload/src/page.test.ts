import { describe, expect, it } from "vitest";
import { renderPage } from "./page";

describe("the page's script", () => {
  it("is one function that reads nothing from its module, called with what the page knows", () => {
    const html = renderPage({ code: "K7Q4MX", nonce: "n0nce", site: "upload.frameos.net" });
    const script = /<script nonce="n0nce">([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(script.startsWith("(function uploadPage(")).toBe(true);
    expect(script.endsWith('({"code":"K7Q4MX"});')).toBe(true);
    // It parses as a script on its own (no import, no module helper).
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toMatch(/\b(require|import|__vite|__name|exports)\b/);
  });

  it("names every element its script looks for", () => {
    const html = renderPage({ code: "", nonce: "n", site: "upload.frameos.net" });
    const script = /<script nonce="n">([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const wanted = [...script.matchAll(/\$\("([a-z-]+)"\)/g)].map((match) => match[1]);
    expect(wanted.length).toBeGreaterThan(15);
    for (const id of wanted) expect(html).toContain(`id="${id}"`);
  });
});
