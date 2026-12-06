import { formatNanoUsd, type CostState, type Trace } from "@/surfaces/comparison/api";

export const requestCostLabels = {
  estimated: "Quoted estimate",
  mock_reported: "Fixture reported",
  provider_reported: "Provider reported",
  supplier_settled: "Supplier settled",
} as const;

export function requestCost(trace: Trace) {
  const estimate = trace.estimated_usd_nanos?.toString();
  const observation = trace.upstream?.reported_usd_nanos ?? undefined;
  const settlement = trace.supplier_settlement?.amount_usd_nanos;
  const fixture = trace.mock_reported_usd_nanos?.toString();
  const state: CostState = settlement != null ? "supplier_settled" : observation != null ? "provider_reported"
    : fixture != null ? "mock_reported" : "estimated";
  return { estimate, observation, settlement, fixture, state, amount: settlement ?? observation ?? fixture ?? estimate };
}

export function costDifference(estimate: string, settled: string) {
  const delta = BigInt(settled) - BigInt(estimate);
  if (delta === 0n) return "Matches estimate";
  const value = formatNanoUsd((delta < 0n ? -delta : delta).toString());
  return `${value} ${delta > 0n ? "above" : "below"} estimate`;
}
