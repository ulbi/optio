import { describe, expect, it } from "vitest";
import { isValidHttpUrl } from "./mcp-transport.js";

describe("isValidHttpUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isValidHttpUrl("http://wiki.example.com/mcp")).toBe(true);
    expect(isValidHttpUrl("https://wiki.example.com/mcp")).toBe(true);
  });

  it("accepts ws and wss URLs", () => {
    expect(isValidHttpUrl("ws://wiki.example.com/mcp")).toBe(true);
    expect(isValidHttpUrl("wss://wiki.example.com/mcp")).toBe(true);
  });

  it("rejects text that is not a URL", () => {
    expect(isValidHttpUrl("not a url at all")).toBe(false);
    expect(isValidHttpUrl("")).toBe(false);
    expect(isValidHttpUrl("wiki.example.com/mcp")).toBe(false);
  });

  it("rejects non-http schemes", () => {
    expect(isValidHttpUrl("ftp://wiki.example.com/mcp")).toBe(false);
    expect(isValidHttpUrl("file:///tmp/mcp")).toBe(false);
  });
});
