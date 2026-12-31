export type Choice = "dark" | "light" | "system";
export type CraftAppearance = { artwork_style: "fold" | "blueprint"; mode?: Choice | null;
  primary_color: string | null; secondary_color: string | null };
export function validMode(value: unknown): Choice | null;
export function paint(root: HTMLElement, value: CraftAppearance | undefined, mode: "dark" | "light"): () => void;
