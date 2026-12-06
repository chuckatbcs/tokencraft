export const clientBudgetPeriods = {
  daily: { label: "Daily", field: "daily_limit_usd_nanos" },
  weekly: { label: "Weekly", field: "weekly_limit_usd_nanos" },
  lifetime: { label: "Lifetime", field: "lifetime_limit_usd_nanos" },
} as const;

export type ClientBudgetPeriod = keyof typeof clientBudgetPeriods;
export const additionalClientPeriods = Object.keys(clientBudgetPeriods) as ClientBudgetPeriod[];

export type ClientBudgetLimits = Partial<Record<(typeof clientBudgetPeriods)[ClientBudgetPeriod]["field"], number | null>>;
export type ClientBudgetWindow = {
  period: ClientBudgetPeriod;
  limit_usd_nanos: number;
  reserved_usd_nanos: string;
  resets_at: string | null;
};
