import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Input, Select } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { useFeatures } from "@/lib/features";
import { useAuth } from "@/lib/auth";
import { errorMessage, isGatewayEndpointUnavailable, withProject, type ProjectScope } from "@/lib/gateway";
import { OneTimeSecret } from "./OneTimeSecret";
import {
  webhooksApi, type IssuedWebhook, type WebhookDelivery, type WebhookDetail, type WebhookPage, type WebhookSubscription,
} from "./api";
import {
  clearWebhookReceipt, creationStorageKey, pendingWebhookCreation, pendingWebhookRedrive, pendingWebhookRotation, pendingWebhookTest,
  redriveStorageKey, rotationStorageKey, stageWebhookCreation, stageWebhookRedrive, stageWebhookRotation,
  stageWebhookTest, webhookTestStorageKey,
  type WebhookCreation, type WebhookCreationInput,
} from "./webhookReceipts";

type Webhooks = {
  destinations: string[]; traceDestinations: string[];
  subscriptions: WebhookPage<WebhookSubscription>; deliveries: WebhookPage<WebhookDelivery>;
};
type Collection = "subscriptions" | "deliveries";
const date = (value: string) => new Date(value).toLocaleString();
const stateLabels: Record<WebhookDelivery["state"], string> = {
  pending: "Pending", sending: "Sending", delivered: "Delivered", dead: "Failed",
};

function eventLabel(delivery: WebhookDelivery) {
  if (delivery.synthetic) {
    if (delivery.format === "otlp") return "Synthetic OpenTelemetry test";
    if (delivery.format === "budget") return "Synthetic budget webhook test";
    if (delivery.format === "catalog") return "Synthetic catalog webhook test";
    return "Synthetic webhook test";
  }
  if (delivery.format === "otlp") return "OpenTelemetry trace";
  if (delivery.format === "budget") return "Budget threshold reached";
  if (delivery.format === "catalog") return "Catalog release";
  return delivery.event_type;
}

function outcomeLabel(outcome: string) {
  if (outcome === "timeout") return "Receiver timed out";
  if (outcome === "subscription_revoked") return "Subscription revoked before the next attempt";
  if (outcome === "signing_version_changed") return "Signing version changed before the next attempt";
  if (outcome === "destination_unavailable") return "Configured destination unavailable";
  if (outcome === "catalog_visibility_changed") return "The release no longer matches this project’s catalog visibility";
  if (outcome === "catalog_preparation_error") return "Could not recheck catalog visibility";
  return outcome.replaceAll("_", " ");
}

export function ProjectWebhooks({ scope }: { scope: ProjectScope }) {
  const { user } = useAuth();
  return <ProjectWebhookPanel key={`${scope.account_id}/${scope.project_id}/${user?.id ?? ""}`}
    scope={scope} actorId={user?.id} />;
}

function ProjectWebhookPanel({ scope, actorId }: { scope: ProjectScope; actorId?: string }) {
  const creationKey = actorId && creationStorageKey(actorId, scope.account_id, scope.project_id);
  const [creation, setCreation] = useState(() => creationKey ? pendingWebhookCreation(creationKey) : undefined);
  const [data, setData] = useState<Webhooks | null>();
  const [before, setBefore] = useState<Partial<Record<Collection, string>>>({});
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<IssuedWebhook>();
  const [selected, setSelected] = useState<string>();
  const activeWrite = useRef<AbortController | null>(null);
  const refresh = () => setRevision((value) => value + 1);
  const updateDelivery = useCallback((delivery: WebhookDelivery) => {
    setData((current) => current && {
      ...current, deliveries: { ...current.deliveries,
        items: current.deliveries.items.map((item) => item.id === delivery.id ? delivery : item),
      },
    });
  }, []);

  useEffect(() => () => activeWrite.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    Promise.all([
      webhooksApi.destinations(scope, signal),
      webhooksApi.traceDestinations(scope, signal).catch((error: unknown) => {
        if (error instanceof ApiError && (error.status === 404 || error.status === 405)) return [];
        throw error;
      }),
      webhooksApi.subscriptions(scope, before.subscriptions, signal),
      webhooksApi.deliveries(scope, before.deliveries, signal),
    ]).then(([destinations, traceDestinations, subscriptions, deliveries]) => {
      if (!signal.aborted) setData({ destinations, traceDestinations, subscriptions, deliveries });
    }).catch((error) => {
      if (signal.aborted) return;
      if (isGatewayEndpointUnavailable(error)) setData(null);
      else setError(errorMessage(error));
    });
    return () => controller.abort();
  }, [scope, revision, before]);

  async function change(action: (signal: AbortSignal) => Promise<void | IssuedWebhook>, notice = "") {
    if (activeWrite.current || issued) return false;
    const controller = new AbortController();
    activeWrite.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await action(signal);
      signal.throwIfAborted();
      if (next) setIssued(next);
      setNotice(notice);
      refresh();
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
      return false;
    } finally {
      activeWrite.current = null;
      setBusy(false);
    }
  }

  function clearCreation() {
    if (creationKey) clearWebhookReceipt(creationKey);
    setCreation(undefined);
  }

  async function submitCreation(attempt: WebhookCreation, allowLegacy: boolean) {
    const created = await change(async (signal) => {
      let legacy = false;
      let missingReceiptSupport = false;
      try {
        let result: IssuedWebhook;
        try {
          result = await webhooksApi.createWithReceipt(scope, attempt.input, attempt.key, signal);
        } catch (error) {
          missingReceiptSupport = isGatewayEndpointUnavailable(error) || (error instanceof ApiError && error.status === 405);
          if (!allowLegacy || attempt.input.format || !missingReceiptSupport || signal.aborted) throw error;
          legacy = true;
          clearCreation();
          result = await webhooksApi.create(scope, attempt.input, signal);
        }
        if (!result?.id || result.signing_version !== 1 || result.format !== attempt.input.format
            || typeof result.signing_secret !== "string" || !result.signing_secret.startsWith("whsec_")) {
          throw new Error("Incomplete subscription issuance response");
        }
        return result;
      } catch (error) {
        if (missingReceiptSupport && !legacy && !signal.aborted) {
          throw new ApiError(0, "creation_unavailable", "This gateway instance can’t recover the signing secret yet. Retry when creation recovery is available.");
        }
        if (isDefiniteClientRejection(error, signal)) {
          clearCreation();
          refresh();
          if (error.status === 409) {
            throw new ApiError(409, error.code, `${error.message}. Check Subscriptions before creating another.`);
          }
          throw error;
        }
        refresh();
        throw new ApiError(0, "creation_receipt", legacy
          ? "Couldn’t confirm creation. Check Subscriptions before creating another."
          : "The creation response was interrupted. Retry creation to recover the signing secret.");
      }
    });
    if (created && before.subscriptions) {
      setBefore((previous) => ({ ...previous, subscriptions: undefined }));
    }
    return created;
  }

  function rotationKey(id: string) {
    return actorId && rotationStorageKey(actorId, scope.account_id, scope.project_id, id);
  }

  function rotate(subscription: WebhookSubscription) {
    const storageKey = rotationKey(subscription.id);
    if (!storageKey || activeWrite.current || issued || creation) return;
    const attempt = stageWebhookRotation(storageKey, subscription.signing_version);
    void change(async (signal) => {
      try {
        const result = await webhooksApi.rotate(scope, subscription.id, attempt.key, attempt.expectedVersion, signal);
        if (!result || result.id !== subscription.id || result.signing_version !== attempt.expectedVersion + 1
            || typeof result.signing_secret !== "string" || !result.signing_secret.startsWith("whsec_")) {
          throw new ApiError(0, "rotation_receipt", "The rotation response was incomplete. Retry to recover the signing key.");
        }
        return result;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          clearWebhookReceipt(storageKey);
          refresh();
        }
        if (error instanceof ApiError && error.status === 404) {
          throw new ApiError(404, "rotation_unavailable", "This gateway version does not support signing key recovery.");
        }
        if (error instanceof SyntaxError || (error instanceof ApiError && error.status === 0)
            || (error instanceof DOMException && error.name === "TimeoutError")) {
          throw new ApiError(0, "rotation_receipt", "The rotation response was interrupted. Retry to recover the signing key.");
        }
        throw error;
      }
    }, "Update the receiver before the signing key overlap ends.");
  }

  function dismissSecret() {
    if (issued) {
      if (issued.signing_version === 1) clearCreation();
      else {
        const storageKey = rotationKey(issued.id);
        if (storageKey) clearWebhookReceipt(storageKey);
      }
    }
    setIssued(undefined);
  }

  function retryDelivery(delivery: WebhookDelivery) {
    void change(async (signal) => {
      const version = delivery.redrive_version;
      const storageKey = actorId && redriveStorageKey(actorId, scope.account_id, scope.project_id, delivery.id);
      const pending = storageKey ? pendingWebhookRedrive(storageKey, version) : undefined;
      if (version === undefined && !pending) {
        try {
          await webhooksApi.redrive(scope, delivery.id, signal);
        } catch (error) {
          refresh();
          if (isDefiniteClientRejection(error, signal)) throw error;
          throw new ApiError(0, "redrive_unconfirmed", "Couldn’t confirm the retry. Check the delivery’s latest status before retrying.");
        }
        return;
      }
      if (!storageKey) throw new Error("An authenticated administrator is required.");
      const attempt = pending ?? (version === undefined ? undefined : stageWebhookRedrive(storageKey, version));
      if (!attempt) throw new Error("The webhook retry receipt is unavailable.");
      try {
        await webhooksApi.redriveWithReceipt(scope, delivery.id, attempt.key, attempt.expectedVersion, signal);
        signal.throwIfAborted();
        clearWebhookReceipt(storageKey);
      } catch (error) {
        refresh();
        if (isDefiniteClientRejection(error, signal) && error.status !== 404 && error.status !== 405) {
          if (error.status === 400 || error.status === 409) clearWebhookReceipt(storageKey);
          throw error;
        }
        throw new ApiError(0, "redrive_unconfirmed", "Couldn’t confirm the retry. Recover the original retry from the delivery details.");
      }
    }, "Delivery retry confirmed.");
  }

  function testKey(id: string) {
    return actorId && webhookTestStorageKey(actorId, scope.account_id, scope.project_id, id);
  }

  function sendTest(subscription: WebhookSubscription) {
    const storageKey = testKey(subscription.id);
    if (!storageKey) return;
    void change(async (signal) => {
      const attempt = stageWebhookTest(storageKey, subscription.signing_version);
      try {
        const receipt = await webhooksApi.sendTest(scope, subscription.id, attempt.key, attempt.expectedVersion, signal);
        signal.throwIfAborted();
        if (!receipt || typeof receipt.delivery_id !== "string" || !/^whd_[a-zA-Z0-9]+$/.test(receipt.delivery_id)) {
          throw new ApiError(0, "invalid_webhook_test_receipt", "The gateway didn't return a webhook test receipt.");
        }
        clearWebhookReceipt(storageKey);
        setBefore((previous) => previous.deliveries ? { ...previous, deliveries: undefined } : previous);
        setSelected(receipt.delivery_id);
      } catch (error) {
        if (isDefiniteClientRejection(error, signal)) {
          if (error.status === 404 || error.status === 405) {
            throw new ApiError(error.status, "webhook_test_unavailable", "Test verification is unavailable on this gateway.");
          }
          clearWebhookReceipt(storageKey);
          refresh();
          throw error;
        }
        throw new ApiError(0, "webhook_test_unconfirmed", "Couldn’t confirm the test. Use Recover test to check the original send.");
      }
    }, "Synthetic test receipt confirmed. Check its delivery attempts below.");
  }

  const disabled = busy || Boolean(issued || creation);
  return (
    <Card className="min-w-0 space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-xl font-semibold">Webhooks</h3>
          <p className="mt-1 text-sm text-muted">Send signed request or workflow outcomes and OpenTelemetry traces to registered receivers.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => { setError(""); refresh(); }}>Refresh webhooks</Button>
      </div>
      {data === undefined && !error && <p className="text-sm text-muted" role="status">Loading webhooks…</p>}
      {data === null && <p className="text-sm text-muted" role="status">Webhook delivery requires a receiver configured on this gateway.</p>}
      {error && <p className="text-sm text-rose-600 dark:text-rose-300" role="alert">{error}</p>}
      {notice && <p className="text-sm text-muted" role="status">{notice}</p>}
      {creation && !issued && <div className="space-y-2 rounded-lg border border-border p-3">
        <p className="wrap-break-word text-sm">Pending creation for {creation.input.name}.</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void submitCreation(creation, false)}>
            {busy ? "Checking creation…" : "Retry creation"}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
            clearCreation();
            setError("Check Subscriptions before creating another.");
            refresh();
          }}>Discard saved attempt</Button>
        </div>
      </div>}
      {data && <div hidden={Boolean(creation)}>
        <AddSubscription destinations={data.destinations} traceDestinations={data.traceDestinations} disabled={disabled || !creationKey}
          create={async (input) => {
            if (!creationKey || activeWrite.current) return false;
            const attempt = stageWebhookCreation(creationKey, input);
            setCreation(attempt);
            return submitCreation(attempt, true);
          }} />
      </div>}
      {issued && <OneTimeSecret key={`${issued.id}:${issued.signing_version}`} label="Webhook signing secret" noun="secret"
        value={issued.signing_secret} dismiss={dismissSecret} />}
      {data && <>
        <section aria-label="Webhook subscriptions" className="space-y-2">
          <h4 className="font-semibold">Subscriptions</h4>
          {data.subscriptions.items.length === 0 && <p className="text-sm text-muted">No subscriptions in this project.</p>}
          <ul className="divide-y divide-border">
            {data.subscriptions.items.map((subscription) => {
              const storageKey = rotationKey(subscription.id);
              const recovery = storageKey && pendingWebhookRotation(storageKey, subscription.signing_version);
              const verificationKey = testKey(subscription.id);
              const testRecovery = verificationKey && pendingWebhookTest(verificationKey);
              const destinationAvailable = (subscription.format === "otlp" ? data.traceDestinations : data.destinations)
                .includes(subscription.destination_id);
              return <li key={subscription.id} className="flex flex-wrap items-start justify-between gap-2 border-t border-border py-3 text-sm">
                <div className="min-w-0 break-all">
                  <p className="font-medium">{subscription.name}{subscription.revoked_at && " · Revoked"}</p>
                  <p className="text-muted">
                    {subscription.destination_id}
                    {subscription.format === "otlp" && ` · OpenTelemetry · ${new Intl.NumberFormat("en-US", {
                      style: "percent", maximumFractionDigits: 2,
                    }).format((subscription.sampling_basis_points ?? 10_000) / 10_000)} sampling`}
                    {subscription.format === "budget" && " · Budget alerts"}
                    {subscription.format === "catalog" && " · Catalog releases"}
                    {subscription.client_ref && ` · Client ${subscription.client_ref}`}
                    {subscription.workflow_app_id && ` · Workflow app ${subscription.workflow_app_id}`}
                    {!subscription.revoked_at && !destinationAvailable && " · Destination unavailable"}
                  </p>
                  <code className="text-xs text-muted">{subscription.id}</code>
                </div>
                {(!subscription.revoked_at || testRecovery) && <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm"
                    disabled={disabled || !verificationKey || (!destinationAvailable && !testRecovery)}
                    onClick={() => sendTest(subscription)}>{testRecovery ? "Recover test" : "Send synthetic test"}</Button>
                  {!subscription.revoked_at && <>
                  {!subscription.workflow_app_id && !subscription.format && <Link className="font-medium text-brand hover:underline"
                    to={`${withProject("/routing", scope.project_id, scope.account_id)}&webhook_subscription_id=${encodeURIComponent(subscription.id)}`}>Try in comparison</Link>}
                  <Button variant="outline" size="sm" disabled={disabled || !actorId} onClick={() => rotate(subscription)}>
                    {recovery ? "Retry signing key rotation" : "Rotate signing key"}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={disabled} onClick={() => {
                    if (window.confirm(`Disable ${subscription.name}?`)) void change((signal) => webhooksApi.revoke(scope, subscription.id, signal), "Subscription disabled.");
                  }}>Disable subscription</Button>
                  </>}
                </div>}
              </li>;
            })}
          </ul>
          <PageControls label="subscriptions" before={before.subscriptions} next={data.subscriptions.next_before}
            select={(cursor) => setBefore((previous) => ({ ...previous, subscriptions: cursor }))} />
        </section>
        <section aria-label="Webhook deliveries" className="space-y-2">
          <h4 className="font-semibold">Deliveries</h4>
          {data.deliveries.items.length === 0 && <p className="text-sm text-muted">No webhook deliveries yet.</p>}
          <ul className="divide-y divide-border">
            {data.deliveries.items.map((delivery) => (
              <li key={delivery.id} className="border-t border-border py-3 text-sm">
                <button type="button" className="flex w-full flex-wrap justify-between gap-2 text-left hover:text-brand"
                  aria-expanded={selected === delivery.id} onClick={() => setSelected(selected === delivery.id ? undefined : delivery.id)}>
                  <span className="min-w-0 break-all"><span className="font-medium">{eventLabel(delivery)}</span>{" "}
                    <span className="font-mono text-xs text-muted">{delivery.synthetic ? delivery.id
                      : delivery.catalog_sequence !== undefined ? `Release ${delivery.catalog_sequence}`
                      : delivery.request_id ?? delivery.workflow_run_id ?? delivery.budget_alert_id}</span>
                  </span>
                  <span>{stateLabels[delivery.state]} · {delivery.attempt_count} {delivery.attempt_count === 1 ? "attempt" : "attempts"}
                    {delivery.state === "pending" && delivery.receiver_available_after && " · Receiver delay"}
                  </span>
                </button>
                {selected === delivery.id && <DeliveryAttempts scope={scope} id={delivery.id} revision={revision}
                  actorId={actorId} disabled={disabled} redrive={retryDelivery} onSyntheticUpdate={updateDelivery} />}
              </li>
            ))}
          </ul>
          <PageControls label="deliveries" before={before.deliveries} next={data.deliveries.next_before}
            select={(cursor) => { setSelected(undefined); setBefore((previous) => ({ ...previous, deliveries: cursor })); }} />
        </section>
      </>}
    </Card>
  );
}

function AddSubscription({ destinations, traceDestinations, disabled, create }: {
  destinations: string[]; traceDestinations: string[]; disabled: boolean; create: (input: WebhookCreationInput) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [format, setFormat] = useState<"event" | "otlp" | "budget" | "catalog">(() => destinations.length || !traceDestinations.length ? "event" : "otlp");
  const [client, setClient] = useState("");
  const [sampling, setSampling] = useState("100");
  const [eventSource, setEventSource] = useState("request");
  const [app, setApp] = useState("");
  const workflows = useFeatures()?.workflows;
  const trace = format === "otlp";
  const budget = format === "budget";
  const catalog = format === "catalog";
  const targets = trace ? traceDestinations : destinations;
  const destination = targets.includes(target) ? target : targets[0] ?? "";
  const workflow = workflows && format === "event" && eventSource === "workflow";
  const validSampling = /^\d{1,3}(\.\d{1,2})?$/.test(sampling) && Number(sampling) <= 100;
  const canSubmit = !disabled && Boolean(name.trim() && destination && (!workflow || app.trim()) && (!trace || validSampling));
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    if (await create({
      name: name.trim(), destination_id: destination, client_ref: workflow || catalog ? null : client.trim() || null,
      workflow_app_id: workflow ? app.trim() : undefined,
      format: format === "event" ? undefined : format,
      sampling_basis_points: trace && Number(sampling) !== 100 ? Math.round(Number(sampling) * 100) : undefined,
    })) {
      setName("");
      setClient("");
      setApp("");
      setSampling("100");
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      {(destinations.length > 0 || traceDestinations.length > 0) && <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">Delivery format
        <Select value={format} disabled={disabled} onValueChange={(value) => {
          setFormat(value === "otlp" || value === "budget" || value === "catalog" ? value : "event");
          setTarget("");
        }}>
          <option value="event" disabled={!destinations.length}>Signed event webhook</option>
          {traceDestinations.length > 0 && <option value="otlp">OpenTelemetry trace</option>}
          {destinations.length > 0 && <option value="budget">Budget alert webhook</option>}
          {destinations.length > 0 && <option value="catalog">Catalog release webhook</option>}
        </Select>
      </label>}
      <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">Subscription name
        <Input value={name} required maxLength={80} disabled={disabled} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">{trace ? "Trace destination" : "Webhook destination"}
        <Select value={destination} required disabled={disabled} onValueChange={(value) => setTarget(value)}>
          {!targets.length && <option value="">No registered destinations</option>}
          {targets.map((id) => <option key={id} value={id}>{id}</option>)}
        </Select>
      </label>
      {format === "event" && <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">Event source
        <Select value={workflow ? "workflow" : "request"} disabled={disabled} onValueChange={(value) => setEventSource(value)}>
          <option value="request">Requests</option>
          {workflows && <option value="workflow">Workflow app</option>}
        </Select>
      </label>}
      {workflow ? <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">Workflow app ID
        <Input value={app} required maxLength={64} placeholder="wfa_…" disabled={disabled} onChange={(event) => setApp(event.target.value)} />
      </label> : !catalog && <label className="min-w-0 w-full max-w-52 space-y-1 text-sm font-medium">{trace ? "Trace client reference" : budget ? "Budget client reference" : "Webhook client reference"}
        <Input value={client} maxLength={64} placeholder="Optional" disabled={disabled} onChange={(event) => setClient(event.target.value)} />
      </label>}
      {trace && <label className="min-w-0 w-full max-w-40 space-y-1 text-sm font-medium">Trace sampling (%)
        <Input type="number" value={sampling} min={0} max={100} step={0.01} required disabled={disabled}
          onChange={(event) => setSampling(event.target.value)} />
      </label>}
      <Button type="submit" disabled={!canSubmit}>Create subscription</Button>
      {trace && <p className="basis-full text-xs text-muted">Requests in a session are sampled together for this subscription. 0% disables automatic traces while synthetic tests remain available.</p>}
      {budget && <p className="basis-full text-xs text-muted">Sends new 80% and 100% project, client, and service principal budget alerts. Enter a client reference to send only that client’s budget alerts.</p>}
      {catalog && <p className="basis-full text-xs text-muted">Sends new public models and alias promotions visible to this project after the current reviewed catalog release.</p>}
    </form>
  );
}

function DeliveryAttempts({ scope, id, revision, actorId, disabled, redrive, onSyntheticUpdate }: {
  scope: ProjectScope; id: string; revision: number; actorId?: string; disabled: boolean; redrive: (delivery: WebhookDelivery) => void;
  onSyntheticUpdate: (delivery: WebhookDelivery) => void;
}) {
  const workflows = useFeatures()?.workflows;
  const [result, setResult] = useState<{ detail?: WebhookDetail; error?: string; revision: number }>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    webhooksApi.detail(scope, id, signal).then((detail) => {
      signal.throwIfAborted();
      setResult({ detail, revision });
      if (detail.delivery.synthetic) onSyntheticUpdate(detail.delivery);
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ error: deadline.aborted ? "Reading delivery status timed out." : errorMessage(error), revision });
    });
    return () => controller.abort();
  }, [scope, id, revision, refresh, onSyntheticUpdate]);
  useEffect(() => {
    const delivery = result?.detail?.delivery;
    if (!delivery?.synthetic || !["pending", "sending"].includes(delivery.state)) return;
    const retryAt = delivery.next_attempt_at ? Date.parse(delivery.next_attempt_at) : Date.now();
    const timer = window.setTimeout(() => setRefresh((value) => value + 1), Math.max(2_500, Math.min(15_000, retryAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [result]);
  if (!result || result.revision !== revision) return <p className="mt-2 text-muted" role="status">Loading delivery attempts…</p>;
  if (result.error) return <div className="mt-2 flex flex-wrap items-center gap-2">
    <p className="text-rose-600 dark:text-rose-300" role="alert">{result.error}</p>
    <Button variant="outline" size="sm" onClick={() => { setResult(undefined); setRefresh((value) => value + 1); }}>Refresh delivery</Button>
  </div>;
  const { delivery, attempts } = result.detail!;
  const pending = !delivery.synthetic && actorId
    && pendingWebhookRedrive(redriveStorageKey(actorId, scope.account_id, scope.project_id, id), delivery.redrive_version);
  const nextAttempt = delivery.next_attempt_at === undefined ? delivery.available_at : delivery.next_attempt_at;
  return (
    <div className="mt-2 space-y-2 bg-surface2/45 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <code className="break-all">{delivery.id}</code>
        {delivery.request_id && <Link className="font-medium text-brand hover:underline"
          to={`${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&request_id=${encodeURIComponent(delivery.request_id)}`}>Open request trace</Link>}
        {workflows && delivery.workflow_run_id && <Link className="font-medium text-brand hover:underline"
          to={withProject(`/dashboard/${scope.account_id}/workflows`, scope.project_id)}>Open Workflows</Link>}
      </div>
      {delivery.synthetic && <p className="text-muted">
        Synthetic payload{delivery.requested_signing_version && ` · Requested signing version ${delivery.requested_signing_version}`}
      </p>}
      {delivery.state === "pending" && <>
        <p className="text-muted">{nextAttempt ? `Eligible from ${date(nextAttempt)}` : "No further attempt scheduled"}</p>
        {delivery.receiver_available_after && <p className="text-muted">
          Delivery to this receiver is paused until {date(delivery.receiver_available_after)}
        </p>}
      </>}
      {delivery.last_error && <p className="text-muted">{outcomeLabel(delivery.last_error)}</p>}
      {delivery.synthetic && attempts.length === 0 && <p className="text-muted">No attempts recorded.</p>}
      <ol className="space-y-1">
        {attempts.map((attempt) => <li key={attempt.number}>
          Attempt {attempt.number} · {date(attempt.started_at)} · {attempt.outcome ? outcomeLabel(attempt.outcome) : "sending"}
          {attempt.http_status && ` (HTTP ${attempt.http_status})`}
          {attempt.signing_version && ` · Signed with version ${attempt.signing_version}`}
          {attempt.signed_with_previous && " and the previous version"}
        </li>)}
      </ol>
      {!delivery.synthetic && (pending || delivery.state === "dead") && <Button variant="outline" size="sm"
        disabled={disabled || (delivery.redrive_version !== undefined && !actorId)}
        onClick={() => redrive(delivery)}>{pending ? "Recover retry" : "Retry delivery"}</Button>}
    </div>
  );
}

function PageControls({ label, before, next, select }: { label: string; before?: string; next: string | null; select: (cursor?: string) => void }) {
  if (!before && !next) return null;
  return <div className="flex flex-wrap gap-2">
    {before && <Button variant="outline" size="sm" onClick={() => select()}>Newest {label}</Button>}
    {next && <Button variant="outline" size="sm" onClick={() => select(next)}>Older {label}</Button>}
  </div>;
}
