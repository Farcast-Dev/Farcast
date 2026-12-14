import * as React from "react";

export type ThemeMode = "dark" | "light";

const STORAGE_KEY = "farcast-theme";

// index.html applies the saved or system theme before the first paint; this reads it from <html> and switches it.
export function useTheme(): [ThemeMode, () => void] {
  const [theme, setTheme] = React.useState<ThemeMode>(() =>
    typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light",
  );
  const toggle = React.useCallback(() => {
    const next: ThemeMode = document.documentElement.classList.toggle("dark") ? "dark" : "light";
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Storage can be refused in sandboxed previews; the switch still works for this visit.
    }
    setTheme(next);
  }, []);
  return [theme, toggle];
}
