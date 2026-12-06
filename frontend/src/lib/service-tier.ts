export const serviceTierLabels = {
  default: "Standard",
  flex: "Flex",
  priority: "Priority",
  ultrafast: "Ultrafast",
} as const;

export type ServiceTier = keyof typeof serviceTierLabels;

export function isServiceTier(value: string | null): value is ServiceTier {
  return value !== null && Object.hasOwn(serviceTierLabels, value);
}
