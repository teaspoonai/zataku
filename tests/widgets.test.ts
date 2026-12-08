import { describe, expect, it } from "vitest";
import { wrap } from "../src/widgets/plugin";

describe("widgets", () => {
  it("wrap a fragment in a page with the app's look and the MCP Apps handshake", () => {
    const page = wrap("<p>hi</p>");
    expect(page).toMatch(/^<!doctype html><html><head><meta charset="utf-8"><style>/);
    expect(page).toContain('"ui/initialize"');
    expect(page).toContain("--color-background-primary");
    expect(page).toMatch(/<body><p>hi<\/p><\/body><\/html>$/);
  });

  it("put the look and the handshake first in a whole document, before its own styles", () => {
    const page = wrap(
      '<!doctype html><html lang="en"><head><style>p{}</style></head><body></body></html>',
    );
    const ours = page.indexOf('"ui/initialize"'),
      theirs = page.indexOf("p{}");
    expect(ours).toBeGreaterThan(page.indexOf("<head>"));
    expect(ours).toBeLessThan(theirs);
    const noHead = wrap("<html><body>x</body></html>");
    expect(noHead).toMatch(/^<html><head><style>/);
  });
});
