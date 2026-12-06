import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, type ProjectScope } from "@/lib/gateway";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import type { KeyScope } from "./api";

export const managementKeyScopes = ["requests:submit", "requests:read", "requests:cancel", "usage:read"] as const satisfies readonly KeyScope[];
export type ManagementScope = (typeof managementKeyScopes)[number];
export type ManagementAccess = "read_only" | "read_write";
export type ManagementPurpose = "inference_credentials" | "chat_presets";

export type ManagementKeyInput = {
  name: string;
  access: ManagementAccess;
  purpose?: ManagementPurpose;
  client_ref?: string;
  allowed_scopes: ManagementScope[];
  expires_in_days: number;
};

export type ManagementKey = {
  id: string;
  name: string;
  access: ManagementAccess;
  purpose: ManagementPurpose;
  client_ref: string | null;
  allowed_scopes: ManagementScope[];
  key_prefix: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
};

type KeyPage = { keys: ManagementKey[]; next_before: string | null };
export type PendingManagementKey = TabReceipt & { input: ManagementKeyInput };

export const managementClientReference = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const managementKeyId = /^mkey_[0-9a-hjkmnp-tv-z]{26}$/;
const scopeSet: ReadonlySet<string> = new Set(managementKeyScopes);

export function validManagementKeyName(name: unknown): name is string {
  return typeof name === "string" && name.trim() === name && name.length > 0
    && Array.from(name).length <= 80 && !/\p{Cc}/u.test(name);
}

function keyPath(scope: ProjectScope, id?: string, before?: string, exact?: string) {
  const query = new URLSearchParams({ account_id: scope.account_id });
  if (before) query.set("before", before);
  if (exact) query.set("credential_id", exact);
  const suffix = id ? `/${encodeURIComponent(id)}` : "";
  return `/v1/projects/${encodeURIComponent(scope.project_id)}/management-keys${suffix}?${query}`;
}

function scopeList(value: unknown): value is ManagementScope[] {
  return Array.isArray(value) && value.length <= scopeSet.size
    && value.every((scope) => typeof scope === "string" && scopeSet.has(scope))
    && new Set(value).size === value.length;
}

function validPurpose(purpose: unknown, access: ManagementAccess, client: string | null | undefined, scopes: ManagementScope[]) {
  if (purpose === "chat_presets") return client == null && scopes.length === 0;
  return (purpose === undefined || purpose === "inference_credentials") && (access === "read_only") === (scopes.length === 0);
}

function checked(raw: ManagementKey, status: number): ManagementKey {
  if (!raw || !managementKeyId.test(raw.id) || !validManagementKeyName(raw.name)
      || (raw.access !== "read_only" && raw.access !== "read_write")
      || (raw.client_ref !== null && (typeof raw.client_ref !== "string" || !managementClientReference.test(raw.client_ref)))
      || !scopeList(raw.allowed_scopes) || !validPurpose(raw.purpose, raw.access, raw.client_ref, raw.allowed_scopes)
      || !/^tc_mgmt_[a-f0-9]{8}$/.test(raw.key_prefix)
      || !Number.isFinite(Date.parse(raw.created_at)) || !Number.isFinite(Date.parse(raw.expires_at))
      || (raw.revoked_at !== null && !Number.isFinite(Date.parse(raw.revoked_at)))) {
    throw new ApiError(status, "invalid_management_key", "The gateway returned incomplete management key details.");
  }
  return {
    id: raw.id, name: raw.name, access: raw.access, client_ref: raw.client_ref, allowed_scopes: raw.allowed_scopes,
    purpose: raw.purpose ?? "inference_credentials",
    key_prefix: raw.key_prefix, created_at: raw.created_at, expires_at: raw.expires_at, revoked_at: raw.revoked_at,
  };
}

export const managementKeysApi = {
  async list(scope: ProjectScope, signal: AbortSignal, before?: string, exact?: string): Promise<KeyPage> {
    if (exact !== undefined && !managementKeyId.test(exact)) {
      throw new ApiError(400, "invalid_management_key_id", "The selected management credential ID is invalid.");
    }
    const page = await gatewayRequest<KeyPage>(keyPath(scope, undefined, before, exact), { cache: "no-store", redirect: "error", signal });
    if (!Array.isArray(page?.keys) || (page.next_before != null && !managementKeyId.test(page.next_before))) {
      throw new ApiError(502, "invalid_management_key_list", "The gateway returned an invalid management key page.");
    }
    if (exact !== undefined && (page.keys.length > 1 || page.keys.some(key => key?.id !== exact) || page.next_before != null)) {
      throw new ApiError(502, "different_management_key", "The gateway did not return the selected management credential.");
    }
    return { keys: page.keys.map((key) => checked(key, 502)), next_before: page.next_before ?? null };
  },
  async create(scope: ProjectScope, intent: PendingManagementKey, signal: AbortSignal) {
    const response = await gatewayResponse(keyPath(scope), {
      method: "POST", cache: "no-store", redirect: "error", signal,
      headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key }, body: JSON.stringify(intent.input),
    });
    const raw = await response.json() as ManagementKey & { token?: string };
    const key = checked(raw, response.status);
    const input = intent.input;
    if (key.name !== input.name || key.access !== input.access || key.client_ref !== (input.client_ref ?? null)
        || key.purpose !== (input.purpose ?? "inference_credentials")
        || key.allowed_scopes.length !== input.allowed_scopes.length
        || !input.allowed_scopes.every((scope) => key.allowed_scopes.includes(scope))) {
      throw new ApiError(response.status, "invalid_management_key_issue", "The gateway returned a key with different permissions.");
    }
    if (response.status === 200) return { key, token: undefined };
    if (response.status !== 201 || typeof raw.token !== "string" || !/^tc_mgmt_[a-f0-9]{64}$/.test(raw.token)
        || !raw.token.startsWith(key.key_prefix)) {
      throw new ApiError(response.status, "invalid_management_key_issue", "The gateway returned an incomplete issuance response.");
    }
    return { key, token: raw.token };
  },
  async revoke(scope: ProjectScope, id: string, signal: AbortSignal) {
    if (!managementKeyId.test(id)) throw new ApiError(400, "invalid_management_key", "The management key identifier is invalid.");
    const response = await gatewayResponse(keyPath(scope, id), { method: "DELETE", cache: "no-store", redirect: "error", signal });
    if (response.status !== 204) {
      throw new ApiError(502, "invalid_management_key_revoke", "The gateway returned an unexpected revocation response.");
    }
  },
};

export function managementKeyStorage(user: string, scope: ProjectScope) {
  return `tokencraft:management-key-issuance:${user}:${scope.account_id}:${scope.project_id}`;
}

export function readManagementKeyIntent(key: string): PendingManagementKey | undefined {
  const receipt = pendingTabReceipt(key);
  const input = receipt?.input as Partial<ManagementKeyInput> | undefined;
  if (!receipt || !input || !validManagementKeyName(input.name)
      || (input.access !== "read_only" && input.access !== "read_write")
      || (input.client_ref !== undefined && (typeof input.client_ref !== "string" || !managementClientReference.test(input.client_ref)))
      || !scopeList(input.allowed_scopes) || !validPurpose(input.purpose, input.access, input.client_ref, input.allowed_scopes)
      || typeof input.expires_in_days !== "number" || !Number.isInteger(input.expires_in_days)
      || input.expires_in_days < 1 || input.expires_in_days > 365) return undefined;
  return { key: receipt.key, stagedAt: receipt.stagedAt, input: {
    name: input.name, access: input.access, client_ref: input.client_ref,
    purpose: input.purpose,
    allowed_scopes: input.allowed_scopes, expires_in_days: input.expires_in_days,
  } };
}

export function stageManagementKey(key: string, input: ManagementKeyInput) {
  return readManagementKeyIntent(key)
    ?? storeTabReceipt(key, { key: crypto.randomUUID(), stagedAt: Date.now(), input });
}

export { clearTabReceipt as clearManagementKeyIntent };
