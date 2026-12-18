import { ImageIcon } from "lucide-react";
import * as React from "react";
import { cn } from "@/lib/utils";

type Align = "left" | "center" | "right" | null;

type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; blocks: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: Array<{ task: boolean | null; blocks: Block[] }> }
  | { type: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { type: "rule" };

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}> ?/;
const ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function startsBlock(line: string, next: string | undefined): boolean {
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    RULE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    ITEM_RE.test(line) ||
    (line.includes("|") && next !== undefined && TABLE_DELIM_RE.test(next))
  );
}

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) body.push(lines[i++] ?? "");
      i++;
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      i++;
      continue;
    }
    if (RULE_RE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? "")) body.push((lines[i++] ?? "").replace(QUOTE_RE, ""));
      blocks.push({ type: "quote", blocks: parseBlocks(body.join("\n")) });
      continue;
    }
    const item = ITEM_RE.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2] ?? "");
      const items: Array<{ task: boolean | null; blocks: Block[] }> = [];
      while (i < lines.length) {
        const match = ITEM_RE.exec(lines[i] ?? "");
        if (!match || /\d/.test(match[2] ?? "") !== ordered) break;
        const indent = (match[1]?.length ?? 0) + (match[2]?.length ?? 0) + 1;
        const body = [match[3] ?? ""];
        i++;
        while (i < lines.length) {
          const next = lines[i] ?? "";
          if (next.trim() && !/^\s/.test(next)) break;
          if (!next.trim() && !/^\s/.test(lines[i + 1] ?? "")) break;
          body.push(next.slice(Math.min(indent, next.length - next.trimStart().length)));
          i++;
        }
        const task = /^\[([ xX])\]\s+/.exec(body[0] ?? "");
        if (task) body[0] = (body[0] ?? "").slice(task[0].length);
        items.push({ task: task ? task[1] !== " " : null, blocks: parseBlocks(body.join("\n")) });
        while (i < lines.length && !(lines[i] ?? "").trim() && ITEM_RE.test(lines[i + 1] ?? "")) i++;
      }
      blocks.push({ type: "list", ordered, start: ordered ? Number.parseInt(item[2] ?? "1", 10) : 1, items });
      continue;
    }
    const delim = lines[i + 1];
    if (line.includes("|") && delim !== undefined && TABLE_DELIM_RE.test(delim)) {
      const align = splitRow(delim).map<Align>((cell) =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : null,
      );
      const head = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) rows.push(splitRow(lines[i++] ?? ""));
      blocks.push({ type: "table", align, head, rows });
      continue;
    }
    const body = [line.trim()];
    i++;
    while (i < lines.length && (lines[i] ?? "").trim() && !startsBlock(lines[i] ?? "", lines[i + 1])) {
      body.push((lines[i++] ?? "").trim());
    }
    blocks.push({ type: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

/** Resolves a link inside the repo against the folder of the file it appears in, or null when it leaves the repo. */
export function resolveRepoPath(fromFile: string, target: string): string | null {
  const clean = target.split(/[?#]/)[0] ?? "";
  if (!clean) return null;
  const parts = clean.startsWith("/") ? [] : fromFile.split("/").slice(0, -1);
  for (const segment of clean.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length ? parts.join("/") : null;
}

interface InlineContext {
  path: string;
  onOpenPath: (path: string, isDir: boolean) => void;
}

const INLINE_RE =
  /(`+)([\s\S]*?[^`])\1(?!`)|(!?)\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)|<(https?:\/\/[^\s>]+)>|(?<![\w\\])(\*\*|__)(?=\S)([\s\S]*?\S)\7(?!\w)|(?<![\w\\*])(\*|_)(?=[^\s*])([\s\S]*?[^\s\\])\9(?![\w*])|~~(?=\S)([\s\S]*?\S)~~|( {2,}|\\)\n/;

const linkClass = "text-info-foreground underline underline-offset-2 hover:text-foreground";

function MarkdownLink({
  href,
  ctx,
  image,
  children,
}: {
  href: string;
  ctx: InlineContext;
  image: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  const label = image ? (
    <span className="inline-flex items-center gap-1">
      <ImageIcon className="size-3.5" />
      {children || "image"}
    </span>
  ) : (
    children
  );
  if (/^(https?:|mailto:)/i.test(href)) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={linkClass}>
        {label}
      </a>
    );
  }
  const repoPath = /^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(href) ? null : resolveRepoPath(ctx.path, href);
  if (!repoPath) return <span>{label}</span>;
  return (
    <button type="button" className={cn(linkClass, "cursor-pointer")} onClick={() => ctx.onOpenPath(repoPath, /\/(?:[?#].*)?$/.test(href))}>
      {label}
    </button>
  );
}

function renderInline(text: string, ctx: InlineContext): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest) {
    const match = INLINE_RE.exec(rest);
    if (!match) {
      out.push(rest);
      break;
    }
    if (match.index > 0) out.push(rest.slice(0, match.index));
    const [whole, ticks, code, bang, label, href, autolink, , strong, , em, strike, br] = match;
    const k = key++;
    if (ticks) {
      out.push(
        <code key={k} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.85em]">
          {code?.trim()}
        </code>,
      );
    } else if (href !== undefined) {
      out.push(
        <MarkdownLink key={k} href={href} ctx={ctx} image={bang === "!"}>
          {renderInline(label ?? "", ctx)}
        </MarkdownLink>,
      );
    } else if (autolink) {
      out.push(
        <MarkdownLink key={k} href={autolink} ctx={ctx} image={false}>
          {autolink}
        </MarkdownLink>,
      );
    } else if (strong !== undefined) {
      out.push(<strong key={k}>{renderInline(strong, ctx)}</strong>);
    } else if (em !== undefined) {
      out.push(<em key={k}>{renderInline(em, ctx)}</em>);
    } else if (strike !== undefined) {
      out.push(<del key={k}>{renderInline(strike, ctx)}</del>);
    } else if (br) {
      out.push(<br key={k} />);
    } else {
      out.push(whole);
    }
    rest = rest.slice(match.index + whole.length);
  }
  return out;
}

const HEADING_CLASS = [
  "border-b pb-1.5 text-xl font-semibold",
  "border-b pb-1 text-lg font-semibold",
  "text-base font-semibold",
  "text-sm font-semibold",
  "text-sm font-semibold",
  "text-sm font-semibold text-muted-foreground",
];

function BlockView({ block, ctx }: { block: Block; ctx: InlineContext }): React.ReactElement {
  switch (block.type) {
    case "heading":
      return React.createElement(
        `h${block.level}`,
        { className: cn("mt-5 first:mt-0 tracking-tight", HEADING_CLASS[block.level - 1]) },
        renderInline(block.text, ctx),
      );
    case "paragraph":
      return <p className="leading-relaxed">{renderInline(block.text, ctx)}</p>;
    case "code":
      return (
        <pre className="overflow-x-auto rounded-lg bg-card p-3 font-mono text-xs leading-relaxed">
          <code>{block.text}</code>
        </pre>
      );
    case "quote":
      return (
        <blockquote className="flex flex-col gap-3 border-l-2 border-input pl-3 text-muted-foreground">
          {block.blocks.map((child, index) => (
            <BlockView key={index} block={child} ctx={ctx} />
          ))}
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={index} className={cn(item.task !== null && "flex list-none items-start gap-2")}>
          {item.task !== null && (
            <input type="checkbox" checked={item.task} disabled readOnly className="mt-1 size-3.5 accent-primary" />
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            {item.blocks.map((child, childIndex) => (
              <BlockView key={childIndex} block={child} ctx={ctx} />
            ))}
          </div>
        </li>
      ));
      return block.ordered ? (
        <ol start={block.start} className="flex list-decimal flex-col gap-1 pl-5">
          {items}
        </ol>
      ) : (
        <ul className="flex list-disc flex-col gap-1 pl-5">{items}</ul>
      );
    }
    case "table":
      return (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full border-collapse text-sm">
            <thead className="bg-card">
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} className="border-b px-3 py-2 font-semibold" style={{ textAlign: block.align[index] ?? "left" }}>
                    {renderInline(cell, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-b last:border-b-0">
                  {block.head.map((_, index) => (
                    <td key={index} className="px-3 py-2 align-top" style={{ textAlign: block.align[index] ?? "left" }}>
                      {renderInline(row[index] ?? "", ctx)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "rule":
      return <hr className="border-border" />;
  }
}

/**
 * Renders repo Markdown as React elements only: raw HTML stays text, images become links (nothing loads
 * from another host), and relative links open the file in the browser instead of navigating the page.
 */
export function Markdown({
  source,
  path,
  onOpenPath,
  className,
}: {
  source: string;
  path: string;
  onOpenPath: (path: string, isDir: boolean) => void;
  className?: string;
}): React.ReactElement {
  const blocks = React.useMemo(() => parseBlocks(source), [source]);
  const ctx = { path, onOpenPath };
  return (
    <div className={cn("flex min-w-0 flex-col gap-3 text-sm text-foreground/90", className)}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} ctx={ctx} />
      ))}
    </div>
  );
}
