import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { useAuth } from "./auth";
import { paint, validMode, type Choice, type CraftAppearance } from "./craft-appearance.mjs";

type Mode = "light" | "dark";
type Theme = { mode: Mode; override: Choice | null; artwork?: CraftAppearance["artwork_style"];
  account?: Choice | null; toggle: () => void; set: (choice: Choice | null) => void };
const ThemeCtx = createContext<Theme>({ mode: "light", override: null, toggle() {}, set() {} });
const key = "tokencraft:device-mode";
const media = window.matchMedia("(prefers-color-scheme: dark)");
function read(name: string) {
  try { return validMode(localStorage.getItem(name)); } catch { return null; }
}

export function ThemeProvider({ surface, defaultMode, children }: {
  surface: string; defaultMode?: Mode; children: ReactNode;
}) {
  const { user } = useAuth();
  const workspace = surface === "dashboard" || surface === "admin";
  const appearance = workspace ? user?.appearance : undefined;
  const [override, change] = useState(() => read(key));
  const [dark, setDark] = useState(media.matches);
  // Older versions saved even implicit defaults, so only use these as a fallback.
  const choice = override ?? validMode(appearance?.mode) ?? read("theme:" + surface) ?? defaultMode ?? "system";
  const mode = choice === "system" ? dark ? "dark" : "light" : choice;
  useLayoutEffect(() => {
    const update = () => setDark(media.matches);
    const sync = () => change(read(key));
    media.addEventListener("change", update);
    window.addEventListener("storage", sync);
    return () => {
      media.removeEventListener("change", update);
      window.removeEventListener("storage", sync);
    };
  }, []);
  useLayoutEffect(() => {
    // Portal menus share the document palette. Always clear it on the way back to marketing.
    const root = document.documentElement;
    root.classList.toggle("dark", mode === "dark");
    if (workspace) return paint(root, appearance, mode);
  }, [appearance, workspace, mode]);
  function set(value: Choice | null) {
    change(value);
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch { /* Page only. */ }
  }
  const toggle = () => set(mode === "dark" ? "light" : "dark");
  return <ThemeCtx.Provider value={{ mode, override, account: appearance?.mode, set, toggle,
    artwork: workspace ? appearance?.artwork_style ?? "fold" : undefined }}>
    <div className={mode === "dark" ? "dark" : ""}>{children}</div>
  </ThemeCtx.Provider>;
}

export const useTheme = () => useContext(ThemeCtx);
