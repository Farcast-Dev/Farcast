import { Marked, type Tokens } from "marked";
import source from "../../../docs/terms-of-service.md?raw";

export interface TermsSection {
  id: string;
  label: string;
}

// GitHub-style heading slugs, so the doc's own links (#known-gaps, #google-antigravity) keep working here.
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");

const [, title = "Terms of Service", body = source] = source.match(/^# (.+)\n([\s\S]*)$/) ?? [];
const sections: TermsSection[] = [];

const marked = new Marked({
  renderer: {
    heading({ tokens, depth, text }: Tokens.Heading) {
      const id = slug(text);
      if (depth === 2) sections.push({ id, label: text });
      return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
    },
    link({ href, tokens }: Tokens.Link) {
      const external = /^https?:/.test(href);
      const attrs = external ? ' target="_blank" rel="noreferrer"' : "";
      return `<a href="${href}"${attrs}>${this.parser.parseInline(tokens)}</a>`;
    },
  },
});

export const terms = {
  title,
  html: marked.parse(body, { async: false }),
  sections,
};
