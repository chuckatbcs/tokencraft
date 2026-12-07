import { useEffect, useMemo, useRef, useState } from "react";
import { FolderInput, RefreshCw, Upload } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { Button, Card, Input } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { useFeatures } from "@/lib/features";
import { errorMessage, gatewayRequest, gatewayResponse, readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi } from "@/surfaces/comparison/api";
import { CopyRequestId } from "./CopyRequestId";

type InventoryAsset = {
  id: string; content_type: string; byte_length: number; expires_at: string; retired_at: string | null;
  retained_at?: string; image_width?: number; image_height?: number;
};
type InventoryPage = { client_ref: string | null; items: InventoryAsset[]; next_before: string | null };
type AssetChange = "retain" | "retire";
const clientHeader = "X-TokenCraft-Client-Ref";
const assetId = /^asset_[0-9a-hjkmnp-tv-z]{26}$/;
const clientReference = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const readTimeout = 10_000;
const maxBytes = 16 * 1024 * 1024;
const mediaTypes = "image/png,image/jpeg,image/webp,image/gif,audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/pcm,video/mp4,video/webm,application/pdf,text/plain";
const expiryFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const importIssues: Record<string, string> = {
  expired: "The Storage Craft picker expired. Start a new import.",
  different_identity: "Use the ArtCraft ID connected to this TokenCraft account.",
  unsupported_selection: "Choose supported input files totaling up to 16 MiB.",
  unavailable: "Storage Craft could not complete the import. Check the file selection and try again.",
  busy: "Storage Craft import is busy. Try again shortly.",
};

function importClientKey(scope: ProjectScope) {
  return `storage-craft-import-client:${scope.account_id}:${scope.project_id}`;
}

function returnClient(scope: ProjectScope) {
  try {
    const client = sessionStorage.getItem(importClientKey(scope)) ?? "";
    return clientReference.test(client) ? client : "";
  } catch { return ""; }
}

function validInventory(page: InventoryPage, client: string | null, retired: boolean, retained: boolean) {
  return page && page.client_ref === client && Array.isArray(page.items) && page.items.length <= 16
    && (page.next_before === null || assetId.test(page.next_before))
    && page.items.every((item) => item && assetId.test(item.id) && typeof item.content_type === "string"
      && Number.isSafeInteger(item.byte_length) && item.byte_length > 0 && item.byte_length <= maxBytes
      && Number.isFinite(Date.parse(item.expires_at))
      && (item.retained_at === undefined ? !retained : Number.isFinite(Date.parse(item.retained_at)))
      && (item.retired_at === null || (retired && Number.isFinite(Date.parse(item.retired_at)))));
}

function bytesLabel(bytes: number) {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  const divisor = bytes < 1024 ** 2 ? 1024 : 1024 ** 2;
  return `${(bytes / divisor).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${divisor === 1024 ? "KiB" : "MiB"}`;
}

export function InputAssetLibrary({ scope, boundClient }: { scope: ProjectScope; boundClient: string | null }) {
  const storageImport = useFeatures()?.storage_craft_import;
  const [params, setParams] = useSearchParams();
  const importResult = params.get("storage_import");
  const [client, setClient] = useState(() => boundClient ?? (importResult ? returnClient(scope) : ""));
  const [draftClient, setDraftClient] = useState(client);
  const [showRetired, setShowRetired] = useState(false);
  const [retainedOnly, setRetainedOnly] = useState(false);
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, refresh] = useState(0);
  const [notice, setNotice] = useState(importResult === "complete" ? "Storage Craft files imported."
    : importResult === "cancelled" ? "Storage Craft import cancelled." : "");
  const [issue, setIssue] = useState(importResult && Object.hasOwn(importIssues, importResult) ? importIssues[importResult] : "");
  const [confirm, setConfirm] = useState<{ id: string; action: AssetChange }>();
  const [upload, setUpload] = useState<File>();
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const activeWrite = useRef<AbortController | undefined>(undefined);
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const before = cursors.at(-1);
  const request = useMemo(() => ({ scope, client, showRetired, retainedOnly, before, revision }),
    [scope, client, showRetired, retainedOnly, before, revision]);
  const [loaded, setLoaded] = useState<{ request: typeof request; page?: InventoryPage; error?: string }>();
  useEffect(() => () => activeWrite.current?.abort(), []);
  useEffect(() => {
    if (!importResult) return;
    try { sessionStorage.removeItem(importClientKey(scope)); } catch { /* Optional client selection hint. */ }
    setParams((previous) => {
      const clean = new URLSearchParams(previous);
      clean.delete("storage_import");
      return clean;
    }, { replace: true });
  }, [importResult, scope, setParams]);

  useEffect(() => {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(readTimeout);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const params = new URLSearchParams(request.scope);
    if (request.before) params.set("before", request.before);
    if (request.showRetired) params.set("include_retired", "true");
    if (request.retainedOnly) params.set("retained_only", "true");
    readGatewayWithBackoff(() => gatewayRequest<InventoryPage>(`/v1/assets?${params}`, {
      cache: "no-store", signal, headers: request.client ? { [clientHeader]: request.client } : undefined,
    }), { backoff, signal, expiresAt: performance.now() + readTimeout }).then((page) => {
      if (!validInventory(page, request.client || null, request.showRetired, request.retainedOnly)) {
        throw new ApiError(0, "invalid_asset_inventory", "The gateway returned an incomplete asset inventory.");
      }
      setLoaded({ request, page });
    }).catch((error) => {
      if (!controller.signal.aborted) {
        const unsupported = error instanceof ApiError && [404, 405].includes(error.status);
        setLoaded({ request, error: unsupported ? "Input asset inventory is unavailable in this scope."
          : deadline.aborted ? "Reading input assets timed out." : errorMessage(error) });
      }
    });
    return () => controller.abort();
  }, [request]);

  async function change(mode: "upload" | AssetChange, id?: string) {
    if (activeWrite.current) return;
    const controller = new AbortController();
    activeWrite.current = controller;
    const deadline = AbortSignal.timeout(mode === "upload" ? 35_000 : 15_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    setBusy(true);
    setIssue("");
    setNotice("");
    try {
      if (mode === "upload" && upload) {
        await comparisonApi.uploadAsset(scope, client || undefined, upload, signal);
        signal.throwIfAborted();
        setUpload(undefined);
        if (fileInput.current) fileInput.current.value = "";
        setNotice("Input asset uploaded.");
      } else if (id) {
        const retain = mode === "retain";
        const path = `/v1/assets/${encodeURIComponent(id)}${retain ? "/retain" : ""}?${new URLSearchParams(scope)}`;
        const response = await gatewayResponse(path, {
          method: retain ? "POST" : "DELETE", cache: "no-store", redirect: "error", signal,
          headers: client ? { [clientHeader]: client } : undefined,
        });
        if (retain) {
          const receipt = await response.json() as Pick<InventoryAsset, "id" | "expires_at" | "retained_at">;
          if (receipt?.id !== id || !receipt.retained_at || !Number.isFinite(Date.parse(receipt.retained_at))
            || !Number.isFinite(Date.parse(receipt.expires_at)) || Date.parse(receipt.retained_at) >= Date.parse(receipt.expires_at)) {
            throw new ApiError(0, "asset_retention_unconfirmed", "The gateway did not acknowledge the retention.");
          }
        } else if (response.status !== 204) {
          throw new ApiError(0, "asset_retirement_unconfirmed", "The gateway did not acknowledge the retirement.");
        }
        signal.throwIfAborted();
        setConfirm(undefined);
        if (!retain) setShowRetired(true);
        setNotice(retain ? "Input asset kept for 30 days." : "Input asset retired.");
      }
      setCursors([]);
      refresh((value) => value + 1);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (mode !== "upload" && error instanceof ApiError && error.status === 404) setConfirm(undefined);
        setIssue(deadline.aborted ? "The change could not be confirmed. Check the inventory and try again if needed." : errorMessage(error));
        refresh((value) => value + 1);
      }
    } finally {
      activeWrite.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function startImport() {
    if (activeWrite.current) return;
    const controller = new AbortController();
    activeWrite.current = controller;
    setBusy(true);
    setIssue("");
    setNotice("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const { authorization_url } = await gatewayRequest<{ authorization_url: string }>(
        `/v1/assets/import/storage-craft?${new URLSearchParams(scope)}`, {
          method: "POST", cache: "no-store", redirect: "error", signal,
          headers: client ? { [clientHeader]: client } : undefined,
        },
      );
      const picker = new URL(authorization_url);
      const local = picker.protocol === "http:" && location.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(picker.hostname) &&
        ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
      if ((picker.protocol !== "https:" && !local) || picker.username || picker.password || picker.hash ||
          picker.pathname !== "/connect" || picker.searchParams.get("app") !== "tokencraft" ||
          picker.searchParams.get("intent") !== "pick") {
        throw new ApiError(0, "invalid_storage_picker", "The gateway returned an invalid Storage Craft picker URL.");
      }
      try { sessionStorage.setItem(importClientKey(scope), client); } catch { /* The gateway already has the scope. */ }
      signal.throwIfAborted();
      location.assign(picker.href);
    } catch (error) {
      if (!controller.signal.aborted) {
        setIssue(errorMessage(error));
        setBusy(false);
      }
    } finally {
      activeWrite.current = undefined;
    }
  }

  const result = loaded?.request === request ? loaded : undefined;
  const page = result?.page;
  return <section aria-labelledby="asset-library-title" className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 id="asset-library-title" className="font-display text-xl font-semibold">Input assets</h2>
        <p className="mt-1 text-sm text-muted">Private uploads expire after one hour. Keep files you want to reuse for 30 days.</p>
      </div>
      <Button type="button" variant="outline" size="sm" disabled={!result || busy} onClick={() => refresh((value) => value + 1)}>
        <RefreshCw className="h-4 w-4" aria-hidden /> Refresh
      </Button>
    </div>
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const value = draftClient.trim();
          if (value && !clientReference.test(value)) {
            setIssue("Enter a valid client reference.");
            return;
          }
          if (value !== client) {
            setUpload(undefined);
            if (fileInput.current) fileInput.current.value = "";
          }
          setClient(value);
          setCursors([]);
          setConfirm(undefined);
          setNotice("");
          setIssue("");
        }}>
          <label className="space-y-1 text-sm font-medium">Client reference
            <Input value={draftClient} onChange={(event) => setDraftClient(event.target.value)} maxLength={64}
              readOnly={Boolean(boundClient)} disabled={busy} placeholder="Unattributed uploads" />
          </label>
          {!boundClient && <Button variant="outline" size="sm" type="submit" disabled={busy}>Apply client</Button>}
        </form>
        <div className="flex flex-wrap gap-3">
          <label className="inline-flex items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={retainedOnly} disabled={busy} onChange={(event) => {
              setRetainedOnly(event.target.checked); setCursors([]); setConfirm(undefined);
            }} /> Kept only
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={showRetired} disabled={busy} onChange={(event) => {
              setShowRetired(event.target.checked); setCursors([]); setConfirm(undefined);
            }} /> Show retired
          </label>
        </div>
      </div>
      <form className="flex flex-wrap items-end gap-2 border-t border-border pt-3" onSubmit={(event) => {
        event.preventDefault();
        if (!upload || busy) return;
        if (upload.size < 1 || upload.size > maxBytes || !mediaTypes.split(",").includes(upload.type)) {
          setIssue("Choose a supported image, audio, video, PDF, or text file between 1 byte and 16 MiB.");
          return;
        }
        void change("upload");
      }}>
        <label className="min-w-0 space-y-1 text-sm font-medium">Upload input
          <Input ref={fileInput} type="file" accept={mediaTypes} disabled={busy}
            onChange={(event) => setUpload(event.target.files?.[0])} className="max-w-full" />
        </label>
        <Button type="submit" size="sm" disabled={!upload || busy}><Upload className="h-4 w-4" aria-hidden /> Upload</Button>
      </form>
      {storageImport && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <p className="text-sm text-muted">Import up to 16 MiB total as private project inputs.</p>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void startImport()}>
          <FolderInput className="h-4 w-4" aria-hidden /> Import from Storage Craft
        </Button>
      </div>}
    </Card>
    {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
    {issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>}
    {!result && <p role="status" className="text-sm text-muted">Loading input assets…</p>}
    {result?.error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{result.error}</p>}
    {page && page.items.length === 0 && <p role="status" className="text-sm text-muted">
      {retainedOnly ? "No kept input assets in this scope." : `No unexpired ${showRetired ? "input assets" : "active input assets"} in this scope.`}
    </p>}
    {page && page.items.length > 0 && <ul aria-label="Scoped uploads" className="space-y-2">
      {page.items.map((asset) => <li key={asset.id}><Card className="space-y-2 p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="wrap-break-word text-sm font-semibold">{asset.content_type} · {bytesLabel(asset.byte_length)}
              {asset.image_width && asset.image_height ? ` · ${asset.image_width} × ${asset.image_height}` : ""}</p>
            <p className="text-xs text-muted">{asset.retired_at ? "Retired" : asset.retained_at ? "Kept" : "Available"} · Expires <time dateTime={asset.expires_at}>
              {expiryFormat.format(new Date(asset.expires_at))} UTC</time></p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <CopyRequestId id={asset.id} kind="asset" />
            {!asset.retired_at && confirm?.id !== asset.id && <>
              {!asset.retained_at && <Button variant="outline" size="sm" disabled={busy} onClick={() => {
                setConfirm({ id: asset.id, action: "retain" }); setIssue(""); setNotice("");
              }}>Keep for 30 days</Button>}
              <Button variant="outline" size="sm" disabled={busy} onClick={() => {
                setConfirm({ id: asset.id, action: "retire" }); setIssue(""); setNotice("");
              }}>Retire asset</Button>
            </>}
          </div>
        </div>
        {confirm?.id === asset.id && !asset.retired_at && <div className="space-y-2 border-t border-border pt-3 text-sm">
          <p>{confirm.action === "retain"
            ? "Keep this private upload for 30 days from today? New requests can use the same asset ID."
            : "Retire this upload? New requests will need another upload. Accepted requests keep their staged inputs."}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void change(confirm.action, asset.id)}>
              {confirm.action === "retain" ? "Confirm retention" : "Confirm retirement"}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
          </div>
        </div>}
      </Card></li>)}
    </ul>}
    {page && (page.next_before || before) && <nav aria-label="Input asset pages" className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={!before || busy} onClick={() => {
        setConfirm(undefined); setCursors((values) => values.slice(0, -1));
      }}>Newer</Button>
      <span className="text-sm text-muted">Page {cursors.length + 1}</span>
      <Button variant="outline" size="sm" disabled={!page.next_before || busy} onClick={() => {
        const cursor = page.next_before;
        if (cursor) { setConfirm(undefined); setCursors((values) => [...values, cursor]); }
      }}>Older</Button>
    </nav>}
  </section>;
}
