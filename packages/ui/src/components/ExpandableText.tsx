export function ExpandableText({ text, label = "Show more" }: { text: string; label?: string }) {
  if (text.length <= 180) return text;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none rounded-sm focus-visible:ring-2 focus-visible:ring-ring">
        <span className="line-clamp-2 group-open:hidden">{text.slice(0, 180)}…</span>
        <span className="text-xs font-medium text-muted-foreground hover:text-foreground">
          <span className="group-open:hidden">{label}</span>
          <span className="hidden group-open:inline">Show less</span>
        </span>
      </summary>
      <pre className="mt-2 max-h-[min(16rem,35dvh)] overflow-auto whitespace-pre-wrap rounded-lg bg-background p-3 text-xs [overflow-wrap:anywhere]">{text}</pre>
    </details>
  );
}
