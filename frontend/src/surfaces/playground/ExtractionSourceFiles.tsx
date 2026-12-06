import { useEffect, useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { parseRetentionDeadline } from "@/lib/deadline";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import type { GenerationAsset, OperationCapability } from "@/lib/operation";
import { comparisonApi } from "@/surfaces/comparison/api";
import type { ExtractionAsset } from "./extractionsApi";

const maxAsset = 384 * 1_024;
export const pdfTextInputBound = 4_096;
const pdfMime = "application/pdf";
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const roles = ["reference_image", "document"] as const;
type Metadata = GenerationAsset & { image_width?: number | null; image_height?: number | null };
type SourceMode = "upload" | "pdf_text" | "pdf_ocr";
export type UploadedExtractionAsset = { name: string; kind: ExtractionAsset["kind"]; metadata: Metadata; mode: SourceMode | null };

export function isLocalPdf(mode: SourceMode | null) {
  return mode === "pdf_text" || mode === "pdf_ocr";
}

export function extractionAssetProfiles(capabilities: OperationCapability[] | undefined) {
  return (capabilities ?? []).filter(({ kind, features }) => kind === "chat" && features?.includes("structured_output"));
}

export function extractionAssetsFit(assets: UploadedExtractionAsset[], profiles: OperationCapability[]) {
  if (assets.some(({ mode }) => mode === null) || assets.filter(({ mode }) => isLocalPdf(mode)).length > 1) return false;
  const providerAssets = assets.filter(({ mode }) => mode === "upload");
  return profiles.some(({ inputs }) => {
    if (Object.entries(inputs ?? {}).some(([role, rules]) => role !== "reference_image" && role !== "document" && rules.min_count > 0)) return false;
    return roles.every((kind) => {
      const selected = providerAssets.filter((asset) => asset.kind === kind);
      const rules = inputs?.[kind];
      if (!rules) return selected.length === 0;
      return selected.length >= rules.min_count && selected.length <= rules.max_count && selected.every(({ metadata }) =>
        rules.media_types.includes(metadata.content_type) && metadata.byte_length <= rules.max_bytes && (!rules.dimensions?.length
          || rules.dimensions.some(({ width, height }) => metadata.image_width === width && metadata.image_height === height)));
    });
  });
}

export function ExtractionSourceFiles({ scope, clientRef, profiles, assets, disabled, onChange, onUploading }: {
  scope: ProjectScope; clientRef: string; profiles: OperationCapability[]; assets: UploadedExtractionAsset[]; disabled: boolean;
  onChange: (assets: UploadedExtractionAsset[]) => void; onUploading: (uploading: boolean) => void;
}) {
  const [file, setFile] = useState<File>();
  const [state, setState] = useState<"idle" | "uploading" | "uploaded">("idle");
  const [issue, setIssue] = useState("");
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const limits = new Map<string, number>();
  for (const profile of profiles) for (const role of roles) {
    const rules = profile.inputs?.[role];
    if (!rules?.max_count) continue;
    for (const mime of rules.media_types) if (role === "document" ? mime === pdfMime : imageTypes.has(mime)) {
      limits.set(mime, Math.min(maxAsset, Math.max(rules.max_bytes, limits.get(mime) ?? 0)));
    }
  }
  const providerPdfLimit = limits.get(pdfMime) ?? 0;
  const accept = new Set(limits.keys());
  if (profiles.length) accept.add(pdfMime);
  useEffect(() => () => request.current?.abort(), []);

  async function upload() {
    if (!file || request.current || disabled || assets.length >= 4) return;
    const maxFile = file.type === pdfMime && profiles.length ? maxAsset : limits.get(file.type);
    if (!maxFile || file.size === 0 || file.size > maxFile || assets.reduce((total, { metadata }) => total + metadata.byte_length, file.size) > 2 * maxAsset) {
      setIssue("Choose a supported image or PDF within the file limits for this model.");
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    request.current = controller;
    onUploading(true);
    setState("uploading");
    setIssue("");
    try {
      const metadata = await comparisonApi.uploadAsset(scope, clientRef, file, signal);
      signal.throwIfAborted();
      if (parseRetentionDeadline(metadata.expires_at) <= Date.now()) throw new Error("The uploaded asset has expired.");
      if (assets.some((asset) => asset.metadata.sha256 === metadata.sha256)) throw new Error("This file is already attached.");
      const kind = file.type === pdfMime ? "document" : "reference_image";
      const mode = kind === "document" && metadata.byte_length > providerPdfLimit ? null : "upload";
      onChange([...assets, { name: file.name, kind, metadata, mode }]);
      setFile(undefined);
      if (input.current) input.current.value = "";
      setState("uploaded");
    } catch (failure) {
      if (!controller.signal.aborted) {
        setState("idle");
        setIssue(failure instanceof Error && failure.message ? failure.message : errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) onUploading(false);
    }
  }

  if (!accept.size && !assets.length) return null;
  return <section aria-label="Extraction attachments" className="space-y-2 border border-border p-3">
    <h4 className="flex items-center gap-2 text-sm font-semibold"><Paperclip className="size-4 text-muted" aria-hidden /> Scoped attachments</h4>
    {assets.length > 0 && <ul className="space-y-1 text-xs">
      {assets.map(({ name, metadata, mode }) => <li key={metadata.id} className="space-y-2">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0"><p className="wrap-anywhere font-medium">{name}</p><p className="wrap-anywhere font-mono text-muted">{metadata.id}</p></div>
          <Button type="button" size="sm" variant="ghost" disabled={disabled || state === "uploading"} aria-label={`Remove ${name}`}
            onClick={() => onChange(assets.filter((asset) => asset.metadata.id !== metadata.id))}><X className="size-4" aria-hidden /></Button>
        </div>
        {metadata.content_type === pdfMime && <div className="space-y-1.5">
          <label className="block space-y-1 text-xs font-medium">PDF handling
            <Select aria-label={`PDF handling for ${name}`} value={mode ?? ""} placeholder="Choose how to read this PDF"
              disabled={disabled || state === "uploading"} onValueChange={(value) => {
                if (value !== "upload" && value !== "pdf_text" && value !== "pdf_ocr") return;
                onChange(assets.map((item) => item.metadata.id === metadata.id ? { ...item, mode: value } : item));
              }}>
              <option value="upload" disabled={metadata.byte_length > providerPdfLimit}>Provider PDF</option>
              <option value="pdf_text" disabled={assets.some((item) => item.metadata.id !== metadata.id && isLocalPdf(item.mode))}>Local PDF text</option>
              <option value="pdf_ocr" disabled={assets.some((item) => item.metadata.id !== metadata.id && isLocalPdf(item.mode))}>Local OCR (scanned PDF)</option>
            </Select>
          </label>
          <p className="text-xs text-muted">{mode === "pdf_text"
            ? "The local extractor sends up to eight pages and 4,096 UTF-8 bytes of digital text to the model."
            : mode === "pdf_ocr" ? "Local OCR sends up to four pages and 4,096 UTF-8 bytes of recognized English text to the model."
              : mode === "upload" ? "The model provider receives the PDF file."
              : metadata.byte_length > providerPdfLimit
                ? "The selected model has no declared PDF support for this file. Choose local extraction or OCR."
                : "Choose how to read this PDF."}</p>
        </div>}
      </li>)}
    </ul>}
    {accept.size > 0 && assets.length < 4 && <>
      <label className="block space-y-1 text-xs font-medium">Image or PDF
        <Input ref={input} type="file" accept={[...accept].join(",")} disabled={disabled || state === "uploading"}
          onChange={(event) => { setFile(event.target.files?.[0]); setIssue(""); setState("idle"); }} />
      </label>
      <p className="text-xs text-muted">Up to 384 KiB per attachment and 768 KiB total. The selected model can have smaller limits.</p>
      <Button type="button" size="sm" variant="outline" disabled={!file || disabled || state === "uploading"} onClick={() => void upload()}>
        {state === "uploading" ? "Uploading…" : "Upload attachment"}
      </Button>
    </>}
    {state === "uploaded" && <p role="status" className="text-xs text-muted">Uploaded to this project.</p>}
    {issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>}
  </section>;
}
