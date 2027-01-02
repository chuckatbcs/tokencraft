// Shared by the private packer and Worker. Compare complete rows, independent of JSON key order.
export function canonicalOffers(offers) {
  return JSON.stringify(offers, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}
