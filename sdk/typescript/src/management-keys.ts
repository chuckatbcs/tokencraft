import { hasIdPrefix, TokenCraftError } from "./http.js";
import type { CallOptions, CredentialBudgetPeriod } from "./types.js";

export type ManagedInferenceScope = "requests:submit" | "requests:read" | "requests:cancel" | "usage:read";

export interface ManagedInferenceKey {
  id: string;
  principal_id: string;
  name: string;
  scopes: ManagedInferenceScope[];
  client_ref: string | null;
  key_prefix: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface ManagedInferenceKeyPage {
  keys: ManagedInferenceKey[];
  next_before: string | null;
}

export interface ManagedInferenceKeyReceipt extends ManagedInferenceKey {
  /** The new credential's bearer. Present only on first issuance. */
  token?: string;
}

export interface ManagedInferenceKeyInput {
  name: string;
  scopes: ManagedInferenceScope[];
  expires_in_days?: number;
  budget?: ManagedInferenceKeyBudget;
}

export interface ManagedInferenceKeyBudget {
  limit_usd_nanos: number;
  period: CredentialBudgetPeriod;
}

export interface ManagedInferenceKeyListOptions extends CallOptions {
  before?: string;
  limit?: number;
}

export interface ManagedInferenceKeyWriteOptions extends CallOptions {
  idempotencyKey: string;
}

export function managedKeyPath(id: string): string {
  if (!hasIdPrefix(id, "pkey_")) throw new TypeError("Supply a valid inference credential ID.");
  return `v1/management/inference-keys/${id}`;
}

export function checkedManagedReceipt(value: ManagedInferenceKeyReceipt, status: number): ManagedInferenceKeyReceipt {
  const validToken = status === 201
    ? typeof value.token === "string" && /^tc_project_[0-9a-f]{64}$/.test(value.token) && value.token.startsWith(value.key_prefix)
    : status === 200 && value.token === undefined;
  if (!hasIdPrefix(value.id, "pkey_") || !hasIdPrefix(value.principal_id, "svc_")
      || !/^tc_project_[0-9a-f]{8}$/.test(value.key_prefix) || !validToken) {
    throw new TokenCraftError(status, "invalid_response", "The gateway returned an inconsistent credential receipt.");
  }
  return value;
}
