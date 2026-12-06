import { Checkbox, Input } from "@/components/ui";
import type { DataRequirements } from "@/lib/routing-policy";

export type Guardrail = {
  allowed_models?: string[];
  allowed_providers?: string[];
  data_requirements?: DataRequirements;
};

type GuardrailDraft = {
  modelLimited: boolean;
  providerLimited: boolean;
  models: string;
  providers: string;
  regions: string;
  retention: string;
  noTraining: boolean;
  abuseOnly: boolean;
  currentAssurance: boolean;
};

const maxRetention = 4_294_967_295;
const field = "block space-y-1 text-sm font-medium";
const tokens = (value: string) => [...new Set(value.split(/[\s,]+/).filter(Boolean))];

export function guardrailDraft(rules: Guardrail = {}): GuardrailDraft {
  return {
    modelLimited: rules.allowed_models !== undefined,
    providerLimited: rules.allowed_providers !== undefined,
    models: rules.allowed_models?.join(", ") ?? "",
    providers: rules.allowed_providers?.join(", ") ?? "",
    regions: rules.data_requirements?.allowed_regions?.join(", ") ?? "",
    retention: String(rules.data_requirements?.max_retention_seconds ?? ""),
    noTraining: rules.data_requirements?.require_no_training === true,
    abuseOnly: rules.data_requirements?.require_abuse_prevention_only === true,
    currentAssurance: rules.data_requirements?.require_current_assurance === true,
  };
}

export function guardrailInput(draft: GuardrailDraft, current?: Guardrail): Guardrail | string {
  const regions = tokens(draft.regions);
  const retention = draft.retention.trim() === "" ? undefined : Number(draft.retention);
  if (retention !== undefined && (!Number.isInteger(retention) || retention < 0 || retention > maxRetention)) {
    return "Enter a whole number of retention seconds from 0 to 4,294,967,295.";
  }
  const data = {
    ...(regions.length ? { allowed_regions: regions } : {}),
    ...(retention !== undefined ? { max_retention_seconds: retention } : {}),
    ...(draft.noTraining || current?.data_requirements?.require_no_training ? { require_no_training: draft.noTraining } : {}),
    ...(draft.abuseOnly || current?.data_requirements?.require_abuse_prevention_only ? { require_abuse_prevention_only: draft.abuseOnly } : {}),
    ...(draft.currentAssurance || current?.data_requirements?.require_current_assurance ? { require_current_assurance: draft.currentAssurance } : {}),
  };
  return {
    ...(draft.modelLimited ? { allowed_models: tokens(draft.models) } : {}),
    ...(draft.providerLimited ? { allowed_providers: tokens(draft.providers) } : {}),
    ...(Object.keys(data).length ? { data_requirements: data } : {}),
  };
}

export function RoutingGuardrailFields({ value, disabled, onChange }: {
  value: GuardrailDraft; disabled?: boolean; onChange: (value: GuardrailDraft) => void;
}) {
  return <>
    <fieldset className="grid gap-3 sm:grid-cols-2" disabled={disabled}>
      <legend className="sr-only">Routing restrictions</legend>
      <div className="space-y-1">
        <label className="flex items-center gap-2 font-medium"><Checkbox checked={value.modelLimited}
          onCheckedChange={(checked) => onChange({ ...value, modelLimited: checked === true })} /> Restrict models</label>
        {value.modelLimited && <label className={field}>Allowed concrete models
          <Input value={value.models} onChange={(event) => onChange({ ...value, models: event.target.value })}
            placeholder="Comma-separated model IDs" />
        </label>}
      </div>
      <div className="space-y-1">
        <label className="flex items-center gap-2 font-medium"><Checkbox checked={value.providerLimited}
          onCheckedChange={(checked) => onChange({ ...value, providerLimited: checked === true })} /> Restrict providers</label>
        {value.providerLimited && <label className={field}>Allowed providers
          <Input value={value.providers} onChange={(event) => onChange({ ...value, providers: event.target.value })}
            placeholder="Comma-separated provider IDs" />
        </label>}
      </div>
      <label className={field}>Allowed processing regions
        <Input value={value.regions} onChange={(event) => onChange({ ...value, regions: event.target.value })}
          placeholder="Any region allowed by project policy" />
      </label>
      <label className={field}>Maximum upstream retention (seconds)
        <Input type="number" min={0} max={maxRetention} step={1} value={value.retention}
          onChange={(event) => onChange({ ...value, retention: event.target.value })} placeholder="Use the inherited limit" />
      </label>
      <label className="flex items-center gap-2 font-medium"><Checkbox checked={value.noTraining}
        onCheckedChange={(checked) => onChange({ ...value, noTraining: checked === true })} /> Require declared exclusion from training</label>
      <label className="flex items-center gap-2 font-medium"><Checkbox checked={value.abuseOnly}
        onCheckedChange={(checked) => onChange({ ...value, abuseOnly: checked === true })} /> Allow only zero or abuse-prevention retention</label>
      <label className="flex items-center gap-2 font-medium"><Checkbox checked={value.currentAssurance}
        onCheckedChange={(checked) => onChange({ ...value, currentAssurance: checked === true })} /> Require a current provider assurance review</label>
    </fieldset>
    {(value.modelLimited || value.providerLimited) && <p className="text-xs text-muted">An enabled but empty allowlist blocks all offers.</p>}
  </>;
}
