export type UnitPriceCeilings = { prompt?: string; completion?: string };

export function isUnitPriceCeiling(value: unknown): value is string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,3})(\.[0-9]{1,6})?$/.test(value)) return false;
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) < 1000 || (whole === "1000" && /^0*$/.test(fraction));
}

export function unitPriceCeilings(prompt: string, completion: string): UnitPriceCeilings | undefined {
  const values = { prompt: prompt.trim(), completion: completion.trim() };
  const configured: UnitPriceCeilings = {};
  for (const field of ["prompt", "completion"] as const) {
    const value = values[field];
    if (!value) continue;
    if (!isUnitPriceCeiling(value)) throw new Error("Enter a unit price from 0 to 1000 USD per million tokens with up to six decimal places.");
    configured[field] = value;
  }
  return configured.prompt || configured.completion ? configured : undefined;
}
