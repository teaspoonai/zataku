import { describe, expect, it } from "vitest";
import { widgetSource } from "../src/widgets/plugin";

describe("a source widgets may load from", () => {
  it("is an https origin, or http on this machine", () => {
    expect(widgetSource("https://cdn.jsdelivr.net")).toBe("https://cdn.jsdelivr.net");
    expect(widgetSource(" https://unpkg.com/ ")).toBe("https://unpkg.com");
    expect(widgetSource("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(widgetSource("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("is nothing else: plain http elsewhere, paths, queries, other schemes", () => {
    for (const s of [
      "http://cdn.example.com",
      "https://cdn.example.com/npm",
      "https://cdn.example.com?x=1",
      "ftp://cdn.example.com",
      "cdn.jsdelivr.net",
      "https://user:pw@cdn.example.com",
      "*",
    ])
      expect(widgetSource(s), s).toBeNull();
  });
});
