import type { AnchorHTMLAttributes } from "react";

// The template is written for Next.js; on this static site a link is a plain anchor.
export default function Link(props: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return <a {...props} />;
}
