export interface BranchLink {
  label: string;
  href: string;
}

export interface BentoCard {
  title: string;
  body: string;
}

export interface LandingContent {
  name: string;
  productMenu: { label: string; items: (BranchLink & { note: string })[] };
  nav: BranchLink[];
  login: BranchLink;
  action: BranchLink;
  hero: {
    title: string;
    description: string;
    install: string;
    subtitle: string;
    secondary: BranchLink;
    note: string;
  };
  // The tools it works with: each one's icon (with a dark-theme file if it differs) and its name, set in the page's
  // own type so every entry reads the same.
  logos: { title: string; items: { name: string; icon: string; darkIcon?: string }[] };
  bento: {
    title: string;
    description: string;
    guardrails: BentoCard;
    review: BentoCard;
    flaky: BentoCard;
    repo: BentoCard;
  };
  faq: {
    title: string;
    description: string;
    docs: BranchLink;
    categories: { category: string; items: { question: string; answer: string }[] }[];
  };
  closing: { title: string; body: string; primary: BranchLink; secondary: BranchLink };
  footer: {
    tagline: string;
    columns: { title: string; links: BranchLink[] }[];
    contact: BranchLink;
    legalLinks: BranchLink[];
    legal: string;
  };
}
