export type ModelMetadata = { author?: string; family?: string };

export function isModelMetadataId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function modelAuthorFilter(value: string): string | undefined {
  if (!value.trim()) return "";
  if (value.length > 1039) return undefined;
  const authors = value.split(",").map((author) => author.trim());
  if (authors.length > 16 || !authors.every(isModelMetadataId) || new Set(authors).size !== authors.length) return undefined;
  return authors.join(",");
}
