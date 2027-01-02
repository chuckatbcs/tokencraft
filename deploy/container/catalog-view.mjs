// Compare complete rows independent of JSON key order and the gateway's Feature enum order.
export function canonicalOffers(offers) {
  return JSON.stringify(offers, (field, value) => {
    if (field === "features" && Array.isArray(value)) return value.toSorted();
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}
