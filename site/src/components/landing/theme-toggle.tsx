import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";

// Switches between light and dark and remembers the choice. index.html applies the saved or system theme before
// the first paint; both icons are rendered and CSS shows the right one, so the server's HTML always matches.
function toggleTheme() {
  const isDark = document.documentElement.classList.toggle("dark");
  try {
    localStorage.setItem("theme", isDark ? "dark" : "light");
  } catch {
    // Private windows can refuse storage; the switch still works for this visit.
  }
}

export function ThemeToggle() {
  return (
    <Button
      variant="ghost"
      size="icon-lg"
      onClick={toggleTheme}
      aria-label="Switch between light and dark theme"
      className="text-muted-foreground hover:text-foreground"
    >
      <Moon aria-hidden className="dark:hidden" />
      <Sun aria-hidden className="hidden dark:block" />
    </Button>
  );
}
