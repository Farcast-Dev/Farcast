export function kiroSessionUrl(id: string | null): string | null {
  return id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
    ? `https://app.kiro.dev/session/${id}`
    : null;
}
