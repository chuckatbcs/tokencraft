import { gatewayRequest, readGatewayWithBackoff, withProject, type ProjectScope } from "@/lib/gateway";
import {
  validEvaluationSuiteSlug, parseEvaluationCases, type EvaluationCase, type EvaluationSuitePage,
  type EvaluationSuiteSummary, type EvaluationSuiteVersion, type EvaluationSuiteVersionPage,
} from "../../../../sdk/typescript/src/evaluation-cases";
export { validEvaluationSuiteSlug, parseEvaluationCases as suiteCases } from "../../../../sdk/typescript/src/evaluation-cases";

export type SuiteSummary = EvaluationSuiteSummary;
export type SavedEvaluationSuite = EvaluationSuiteVersion;

function summary(value: SuiteSummary) {
  if (!value || !validEvaluationSuiteSlug(value.slug)
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !Number.isSafeInteger(value.case_count) || value.case_count < 1 || value.case_count > 8
    || typeof value.created_at !== "string" || !Number.isFinite(Date.parse(value.created_at))) {
    throw new Error("The gateway returned invalid suite metadata.");
  }
  return value;
}

function version(value: SavedEvaluationSuite, slug: string, revision: number, clientRef: string) {
  summary(value);
  if (value.slug !== slug || value.revision !== revision || (value.client_ref ?? "") !== clientRef) {
    throw new Error("The gateway returned a different suite revision.");
  }
  const cases = parseEvaluationCases(JSON.stringify(value.cases));
  if (cases.length !== value.case_count) throw new Error("The gateway returned incomplete suite cases.");
  return { ...value, cases };
}

function path(scope: ProjectScope, suffix = "") {
  return withProject(`/v1/projects/${encodeURIComponent(scope.project_id)}/evaluation-suites${suffix}`, undefined, scope.account_id);
}

function headers(clientRef: string) {
  return clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined;
}

function read<T>(url: string, clientRef: string, abort: AbortSignal) {
  const timeout = 10_000;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  return readGatewayWithBackoff(
    () => gatewayRequest<T>(url, { signal, cache: "no-store", redirect: "error", headers: headers(clientRef) }),
    { backoff: { current: undefined }, expiresAt: performance.now() + timeout, signal },
  );
}

export const evaluationSuitesApi = {
  async list(scope: ProjectScope, clientRef: string, abort: AbortSignal, after?: string) {
    const url = path(scope) + (after ? `&after=${encodeURIComponent(after)}` : "");
    const page = await read<EvaluationSuitePage>(url, clientRef, abort);
    if (!Array.isArray(page?.suites) || page.suites.length > 25
      || (page.next_after !== null && !validEvaluationSuiteSlug(page.next_after))) {
      throw new Error("The gateway returned an invalid suite list.");
    }
    return { suites: page.suites.map(summary), next_after: page.next_after };
  },
  async versions(scope: ProjectScope, clientRef: string, slug: string, abort: AbortSignal, before?: number) {
    const url = path(scope, `/${slug}/versions`) + (before === undefined ? "" : `&before=${encodeURIComponent(before)}`);
    const page = await read<EvaluationSuiteVersionPage>(url, clientRef, abort);
    if (!Array.isArray(page?.versions) || page.versions.length > 25 || page.versions.some(item => item?.slug !== slug)
      || (page.next_before !== null && (!Number.isSafeInteger(page.next_before) || page.next_before < 1))) {
      throw new Error("The gateway returned an invalid revision list.");
    }
    return { versions: page.versions.map(summary), next_before: page.next_before };
  },
  async load(scope: ProjectScope, clientRef: string, slug: string, revision: number, abort: AbortSignal) {
    const received = await read<SavedEvaluationSuite>(path(scope, `/${slug}/versions/${revision}`), clientRef, abort);
    return version(received, slug, revision, clientRef);
  },
  async save(scope: ProjectScope, clientRef: string, slug: string, cases: EvaluationCase[], abort: AbortSignal, expected?: number) {
    const received = await gatewayRequest<SavedEvaluationSuite>(path(scope, expected === undefined ? "" : `/${slug}`), {
      method: expected === undefined ? "POST" : "PUT",
      signal: AbortSignal.any([abort, AbortSignal.timeout(12_000)]), cache: "no-store", redirect: "error",
      headers: { ...headers(clientRef), "Content-Type": "application/json" },
      body: JSON.stringify(expected === undefined ? { slug, cases } : { expected_revision: expected, cases }),
    });
    return version(received, slug, (expected ?? 0) + 1, clientRef);
  },
};
