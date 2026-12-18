import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePatch } from "../src/components/repo/DiffView.tsx";
import { Markdown, parseBlocks, resolveRepoPath } from "../src/components/repo/Markdown.tsx";

describe("parsePatch", () => {
  test("numbers old and new lines and drops file headers", () => {
    const rows = parsePatch(
      ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -2,3 +2,3 @@", " keep", "-old", "+new", " tail", ""].join("\n"),
    );
    expect(rows).toEqual([
      { kind: "hunk", text: "@@ -2,3 +2,3 @@" },
      { kind: "context", text: "keep", oldNo: 2, newNo: 2 },
      { kind: "del", text: "old", oldNo: 3, newNo: null },
      { kind: "add", text: "new", oldNo: null, newNo: 3 },
      { kind: "context", text: "tail", oldNo: 4, newNo: 4 },
    ]);
  });
});

describe("Markdown", () => {
  test("parses tables, task lists, nested lists and fenced code", () => {
    const blocks = parseBlocks(
      ["| A | B |", "|:--|--:|", "| 1 | 2 |", "", "- [x] done", "- top", "  - nested", "", "```ts", "const x = 1;", "```"].join("\n"),
    );
    expect(blocks.map((block) => block.type)).toEqual(["table", "list", "code"]);
    expect(blocks[0]).toEqual({ type: "table", align: ["left", "right"], head: ["A", "B"], rows: [["1", "2"]] });
    const list = blocks[1];
    if (list?.type !== "list") throw new Error("expected a list");
    expect(list.items[0]?.task).toBe(true);
    expect(list.items[1]?.blocks.map((block) => block.type)).toEqual(["paragraph", "list"]);
  });

  test("resolves repo links against the file's folder and refuses to leave the repo", () => {
    expect(resolveRepoPath("docs/guide.md", "../src/index.ts")).toBe("src/index.ts");
    expect(resolveRepoPath("docs/guide.md", "./img.png#top")).toBe("docs/img.png");
    expect(resolveRepoPath("README.md", "../outside.md")).toBeNull();
  });

  test("never renders raw HTML, images or script links", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        source: [
          "<script>alert(1)</script>",
          "",
          "![logo](https://tracker.example/pixel.png) [bad](javascript:alert(1)) [site](https://example.com)",
        ].join("\n"),
        path: "README.md",
        onOpenPath: () => {},
      }),
    );
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });
});
