import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { useAuth } from "./auth";
import { paint, validMode, type Choice, type CraftAppearance } from "./craft-appearance.mjs";

type Mode = "light" | "dark";
type Artwork = CraftAppearance["artwork_style"];
type Theme = { mode: Mode; override: Choice | null; artwork?: Artwork; setArt?: (value: Artwork) => void;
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
  const workspace = surface === "dashboard" || surface === "admin" || (surface === "auth" && !!user);
  const appearance = user?.appearance;
  // Guests can preview either family. Their local choice never overwrites a member preference.
  const [guestArt, setGuestArt] = useState<Artwork>(() => {
    try { return localStorage.getItem("tokencraft:guest-artwork") === "blueprint" ? "blueprint" : "fold"; }
    catch { return "fold"; }
  });
  function setArt(value: Artwork) {
    setGuestArt(value);
    try { localStorage.setItem("tokencraft:guest-artwork", value); } catch { /* Page only. */ }
  }
  const [override, change] = useState(() => read(key));
  const [dark, setDark] = useState(media.matches);
  // Older versions saved even implicit defaults, so only use these as a fallback.
  const choice = override ?? validMode(appearance?.mode) ?? (user ? "dark" : read("theme:" + surface) ?? defaultMode ?? "system");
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
    artwork: workspace || surface === "marketing" ? appearance?.artwork_style ?? (user ? "fold" : guestArt) : undefined,
    setArt: !user && surface === "marketing" ? setArt : undefined }}>
    <div className={mode === "dark" ? "dark" : ""}>{children}</div>
  </ThemeCtx.Provider>;
}

export const useTheme = () => useContext(ThemeCtx);
