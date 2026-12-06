import { useEffect, useRef, useState } from "react";
import { isDefiniteClientRejection } from "@/lib/api";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { comparisonApi } from "@/surfaces/comparison/api";
import type { ModelSubmission } from "@/surfaces/comparison/modelSubmission";
import { receiptId } from "@/surfaces/requests/mediaComparisonApi";
import { imageModelId, isImageComparisonFormat, prepareImageComparison, type ImageReviewSlot, type ImageTrialSlot, type ImageWorkload } from "./imageComparisonApi";

type Run = TabReceipt & ImageWorkload & { slots: ImageTrialSlot[] };
type SlotFeedback = { busy?: boolean; error?: string; canRetry?: boolean };
const attemptKey = /^[0-9a-f-]{36}$/;

function storedSlot(value: unknown): value is ImageTrialSlot {
  const slot = value as ImageTrialSlot | null;
  return Boolean(slot && typeof slot.key === "string" && attemptKey.test(slot.key)
    && typeof slot.model === "string" && imageModelId.test(slot.model) && typeof slot.offer === "string" && imageModelId.test(slot.offer)
    && (slot.requestId === undefined || typeof slot.requestId === "string" && receiptId.test(slot.requestId))
    && (slot.rejected === undefined || slot.rejected === true && slot.requestId === undefined));
}

function readRun(storageKey: string): Run | undefined {
  const value = pendingTabReceipt(storageKey);
  if (!value || !Array.isArray(value.slots) || ![2, 3].includes(value.slots.length) || !value.slots.every(storedSlot)
      || !isImageComparisonFormat(value.format) || typeof value.ratio !== "string" || !/^\d{1,5}:\d{1,5}$/.test(value.ratio)
      || new Set(value.slots.map(({ key }) => key)).size !== value.slots.length
      || new Set(value.slots.map(({ model }) => model)).size !== value.slots.length) return;
  return { key: value.key, stagedAt: value.stagedAt, ratio: value.ratio, format: value.format,
    slots: value.slots.map(({ model, offer, key, requestId, rejected }) => ({ model, offer, key, requestId, rejected })) };
}

export function useImageComparisonRun(scope: ProjectScope, actor: string, client: string | null) {
  const storageKey = `tokencraft:image-comparison/v1/${JSON.stringify([actor, scope.account_id, scope.project_id, client])}`;
  const [run, setRun] = useState(() => readRun(storageKey));
  const current = useRef(run);
  const [feedback, setFeedback] = useState<Record<string, SlotFeedback>>({});
  const [originals] = useState(() => new Map<string, ModelSubmission>());
  const [active] = useState(() => new Map<string, AbortController>());
  useEffect(() => () => { for (const controller of active.values()) controller.abort(); }, [active]);

  function persist(next: Run) {
    current.current = next;
    storeTabReceipt(storageKey, next);
    setRun(next);
  }

  function update(key: string, state: Partial<ImageTrialSlot>) {
    const existing = current.current;
    if (!existing) return;
    persist({ ...existing, slots: existing.slots.map((slot) => slot.key === key ? { ...slot, ...state } : slot) });
  }

  function report(key: string, state: SlotFeedback) {
    setFeedback((previous) => ({ ...previous, [key]: state }));
  }

  async function act(key: string, kind: "submit" | "recover") {
    const slot = current.current?.slots.find((entry) => entry.key === key);
    if (!slot || slot.requestId || slot.rejected || active.has(key)) return;
    const original = originals.get(key);
    if (kind === "submit" && !original) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    active.set(key, controller);
    report(key, { busy: true });
    try {
      let id: string;
      if (kind === "recover") {
        const lookup = await comparisonApi.lookupReceipt(scope, key, signal);
        if (controller.signal.aborted) return;
        if (lookup.state !== "found") {
          report(key, { canRetry: lookup.state === "missing" && Boolean(original),
            error: lookup.state === "missing" ? "No receipt was visible when the gateway checked."
              : "Receipt lookup is unavailable. Check Request history for this project." });
          return;
        }
        id = lookup.id;
      } else {
        id = await comparisonApi.run(original!, signal);
      }
      if (controller.signal.aborted) return;
      if (!receiptId.test(id) || current.current?.slots.some((other) => other.key !== key && other.requestId === id)) {
        report(key, { error: "The gateway did not return a distinct request receipt. Recover this slot before retrying." });
        return;
      }
      originals.delete(key);
      update(key, { requestId: id });
      report(key, {});
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (kind === "submit" && isDefiniteClientRejection(failure, signal) && failure.code !== "idempotency_conflict") {
        originals.delete(key);
        update(key, { rejected: true });
      }
      report(key, { error: timeout.aborted ? "Timed out waiting for the gateway. Check this slot’s receipt." : errorMessage(failure) });
    } finally {
      active.delete(key);
    }
  }

  function start({ ratio, format }: ImageWorkload, slots: ImageReviewSlot[], prompt: string) {
    if (current.current || active.size || readRun(storageKey)) return false;
    const attempts = slots.map((slot) => ({
      model: slot.model, offer: slot.offer, key: crypto.randomUUID(),
    }));
    attempts.forEach((attempt, index) => {
      originals.set(attempt.key, prepareImageComparison(scope, client, slots[index], prompt, attempt.key));
    });
    persist({ ratio, format, key: crypto.randomUUID(), stagedAt: Date.now(), slots: attempts });
    for (const slot of attempts) void act(slot.key, "submit");
    return true;
  }

  function clear() {
    if (active.size) return;
    originals.clear();
    current.current = undefined;
    clearTabReceipt(storageKey);
    setRun(undefined);
    setFeedback({});
  }

  return { run, feedback, start, clear, recover: (key: string) => act(key, "recover"),
    retry: (key: string) => feedback[key]?.canRetry ? act(key, "submit") : undefined };
}
