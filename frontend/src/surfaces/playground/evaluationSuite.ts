import { evaluationRows, parseEvaluationCases, type EvaluationCase } from "../../../../sdk/typescript/src/evaluation-cases";
export { evaluationMatches } from "../../../../sdk/typescript/src/evaluation-cases";
import { parseDollarCap } from "@/lib/routing-policy";
import { parseClientReference } from "@/surfaces/comparison/modelSubmission";
import { batchIdPattern, type BatchInput, type ChatBatch, type EvaluationSuiteRef } from "@/surfaces/requests/chatBatchesApi";

export type EvaluationPlan = {
  key: string; input: BatchInput; cases: EvaluationCase[]; models: string[]; cap: number; clientRef: string;
  suite?: EvaluationSuiteRef;
};

export function evaluationAppRef(suite?: EvaluationPlan["suite"]) {
  return suite ? `ev.${suite.slug}.${suite.revision.toString(36)}` : "playground-evaluation";
}

export const evaluationExample = JSON.stringify([
  { name: "Arithmetic", prompt: "Return only the sum of 8 and 13.", check: { exact: "21" } },
  { name: "JSON classification", prompt: 'Return only a JSON object with "category" set to the animal class of a salmon.',
    check: { pointer: "/category", equals: "fish" } },
], null, 2);

export function evaluationPlan(raw: string, models: string[], output: string, budget: string, client: string): EvaluationPlan {
  const cases = parseEvaluationCases(raw);
  const cap = parseDollarCap(budget);
  const clientRef = parseClientReference(client);
  if (cap === undefined || cap === null) throw new Error("Enter the maximum estimated USD cost per request.");
  if (clientRef === undefined) throw new Error("Enter a valid client reference or leave it blank.");
  const key = crypto.randomUUID();
  const input = { requests: evaluationRows(cases, models, Number(output), key) };
  return { key, input, cases, models: models.slice(), cap, clientRef };
}

export function matchEvaluationBatch(batch: ChatBatch, plan: EvaluationPlan, statusUrl: string, expectedId?: string) {
  if (!batch || !batchIdPattern.test(batch.id) || (expectedId && batch.id !== expectedId) || batch.status_url !== statusUrl
      || !["submitting", "in_progress", "completed"].includes(batch.status)
      || !Array.isArray(batch.items) || batch.item_count !== plan.input.requests.length || batch.items.length !== batch.item_count
      || !batch.items.every((item, i) => item.ordinal === i && item.custom_id === plan.input.requests[i].custom_id)) {
    throw new Error("The gateway returned a receipt for a different evaluation.");
  }
  if (batch.evaluation_suite?.slug !== plan.suite?.slug || batch.evaluation_suite?.revision !== plan.suite?.revision) {
    throw new Error("The gateway did not confirm the reviewed evaluation suite revision.");
  }
  const admitted = batch.items.flatMap(({ request_id }) => request_id ? [request_id] : []);
  if (new Set(admitted).size !== admitted.length) throw new Error("The gateway returned duplicate evaluation receipts.");
}
