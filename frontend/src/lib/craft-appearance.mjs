// Generated from Crafting Hub by scripts/appearance/export.mjs. Edit the source in Hub.
const artcraftBlue = "#4e7bfb";
const palettes = {
    artcraftBlue: {
        mark: artcraftBlue,
        artworkColor: `ArtCraft blue (${artcraftBlue})`,
        light: { accent: artcraftBlue, fill: artcraftBlue, hover: "#4875f2", foreground: "#0b1020", text: "#2849b7" },
        dark: { accent: artcraftBlue, fill: "#3d68ea", hover: "#3560dd", foreground: "#fff", text: "#8ba9ff" },
    },
    classicOrange: {
        mark: "#f06a2e",
        artworkColor: "burnt orange",
        light: { accent: "#c15b1d", fill: "#bf540b", hover: "#a0440b", foreground: "#fffbf5", text: "#9f420f" },
        dark: { accent: "#f66b2d", fill: "#ca4516", hover: "#b53c12", foreground: "#fff", text: "#f97f48" },
    },
};
const secondaryPalette = palettes.artcraftBlue;
function themedColor(role, palette = secondaryPalette) {
    return `light-dark(${palette.light[role]}, ${palette.dark[role]})`;
}
const secondaryColorStyles = {
    "--accent-artcraft": palettes.artcraftBlue.mark,
    "--accent-artcraft-text": themedColor("text", palettes.artcraftBlue),
    "--accent": themedColor("accent"),
    "--accent-fill": themedColor("fill"),
    "--accent-hover": themedColor("hover"),
    "--accent-fg": themedColor("foreground"),
    "--accent-text": themedColor("text"),
};
const personalizedCookie = "craft-hub-personalized";
function isHexColor(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
function channels(hex) {
    return [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16));
}
function brightness(hex) {
    const [r, g, b] = channels(hex).map(channel => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
}
function contrast(a, b) {
    const ratio = brightness(a) / brightness(b);
    return Math.max(ratio, 1 / ratio);
}
function blend(hex, target, amount) {
    return channels(hex).map(c => Math.round(c + (target - c) * amount));
}
function mix(hex, target, amount) {
    return "#" + blend(hex, target, amount).map(c => c.toString(16).padStart(2, "0")).join("");
}
function homeFoldColors(primary, secondary, dark) {
    const main = isHexColor(primary) ? primary : secondary;
    if (!isHexColor(main)) {
        return dark
            ? { ink: "150 180 255", shade: "64 106 250", highlight: "210 229 255" }
            : { ink: "87 116 189", shade: "34 79 222", highlight: "87 116 189" };
    }
    const tint = (hex, amount) => blend(hex, dark ? 255 : 0, amount).join(" ");
    const ink = tint(main, dark ? .38 : .3);
    return {
        ink,
        shade: tint(isHexColor(secondary) ? secondary : main, .16),
        highlight: dark ? tint(main, .76) : ink,
    };
}
function buttonColors(fill) {
    const light = contrast(fill, "#000000") >= contrast(fill, "#ffffff");
    const foreground = light ? "#000000" : "#ffffff";
    const hover = mix(fill, light ? 0 : 255, 0.12);
    const readable = contrast(hover, foreground) >= 4.5;
    return { foreground, hover: readable ? hover : mix(fill, light ? 255 : 0, 0.12) };
}
const lightSurface = mix("#eae5db", 0, 0.11);
const darkSurface = mix("#2a2a2c", 255, 0.13);
function onSurface(hex, ratio) {
    function shade(background, toward) {
        for (let step = 0; step < 40; step++) {
            const color = mix(hex, toward, step / 40);
            if (contrast(color, background) >= ratio)
                return color;
        }
        return toward ? "#ffffff" : "#000000";
    }
    return `light-dark(${shade(lightSurface, 0)}, ${shade(darkSurface, 255)})`;
}
function hubColorStyles(colors) {
    const styles = { ...secondaryColorStyles };
    const primary = colors?.primary_color;
    const secondary = colors?.secondary_color;
    if (isHexColor(primary)) {
        const { foreground, hover } = buttonColors(primary);
        styles["--accent"] = onSurface(primary, 3);
        styles["--accent-fill"] = primary;
        styles["--accent-line"] = "var(--accent)";
        styles["--accent-hover"] = hover;
        styles["--accent-fg"] = foreground;
        styles["--accent-text"] = onSurface(primary, 4.5);
        styles["--accent-detail"] = "var(--accent-text)";
        styles["--crease-fill"] = "var(--accent-fill)";
        styles["--crease-fg"] = "var(--accent-fg)";
        styles["--crease-hover"] = "var(--accent-hover)";
    }
    if (isHexColor(secondary)) {
        const { foreground, hover } = buttonColors(secondary);
        styles["--secondary"] = secondary;
        styles["--secondary-text"] = onSurface(secondary, 4.5);
        styles["--secondary-line"] = onSurface(secondary, 3);
        styles["--secondary-fg"] = foreground;
        styles["--secondary-hover"] = hover;
        styles["--secondary-hover-fg"] = foreground;
    }
    return styles;
}

// Each artwork family supplies a field behind product illustrations and a short heading rule.
const families = {
  fold: {
    field: "repeating-linear-gradient(116deg, transparent 0 14px, var(--craft-thread) 14px 15px, transparent 15px 18px), linear-gradient(116deg, transparent 45%, var(--craft-thread) 45% 62%, transparent 62%)",
    rule: "repeating-linear-gradient(115deg,transparent 0 3px,var(--craft-detail) 3px 5px)",
  },
  blueprint: {
    field: "radial-gradient(circle at 1px 1px,var(--craft-detail) 1px,transparent 1.5px) 0 0 / 36px 36px, linear-gradient(var(--craft-thread) 1px,transparent 1px) 0 0 / 18px 18px, linear-gradient(90deg,var(--craft-thread) 1px,transparent 1px) 0 0 / 18px 18px",
    rule: "linear-gradient(var(--craft-detail),var(--craft-detail)) center / 100% 1px no-repeat, repeating-linear-gradient(90deg,transparent 0 5px,var(--craft-detail) 5px 6px)",
  },
};
export const validMode = value => ["dark", "light", "system"].includes(value) ? value : null;
export function appearanceOf(session) {
  const value = session?.appearance;
  if (!Object.hasOwn(families, value?.artwork_style) || typeof value.artwork_style !== "string") return;
  const color = value => isHexColor(value) ? value.toLowerCase() : null;
  return { artwork_style: value.artwork_style, primary_color: color(value.primary_color),
    secondary_color: color(value.secondary_color), mode: validMode(session.appearanceMode ?? value.mode) };
}

export function paint(root, appearance, mode) {
  const value = appearanceOf({ appearance });
  const family = value?.artwork_style ?? "fold";
  const colors = hubColorStyles(value);
  const vars = {
    canvas: "light-dark(#f3f0ea, #1a1a1b)", surface: "light-dark(#faf7f1, #222223)",
    raised: "light-dark(#fffcf7, #2a2a2c)", sunken: "light-dark(#eae5db, #141415)",
    ink: "light-dark(#26221e, #f2f2f3)", muted: "light-dark(#5f554c, #b4b4b7)",
    line: "light-dark(#d8d2c8, #39393b)", edge: "light-dark(#bab1a6, #505054)",
    link: colors["--accent-text"], focus: colors["--accent"], fill: colors["--accent-fill"],
    hover: colors["--accent-hover"], label: colors["--accent-fg"],
    detail: colors["--secondary-text"] ?? colors["--accent-text"],
    thread: "color-mix(in srgb, var(--craft-detail) 32%, transparent)",
    soft: "color-mix(in srgb, var(--craft-focus) 11%, var(--craft-surface))",
    ...families[family],
  };
  root.dataset.craftMode = mode;
  root.dataset.artwork = family;
  root.style.colorScheme = mode;
  for (const [name, css] of Object.entries(vars)) root.style.setProperty("--craft-" + name, css);
  return () => {
    for (const name of Object.keys(vars)) root.style.removeProperty("--craft-" + name);
    root.style.removeProperty("color-scheme");
    delete root.dataset.craftMode;
    delete root.dataset.artwork;
  };
}
