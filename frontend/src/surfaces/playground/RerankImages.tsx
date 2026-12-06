import { useEffect, useRef, useState } from "react";
import { Button, Input } from "@/components/ui";
import { parseRetentionDeadline } from "@/lib/deadline";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import type { GenerationAsset, OperationCapability } from "@/lib/operation";
import { comparisonApi } from "@/surfaces/comparison/api";

type ImageConstraint = NonNullable<NonNullable<OperationCapability["inputs"]>["reference_image"]>;
type ImageAsset = GenerationAsset & { image_width?: number; image_height?: number };
export type RerankImage = { name: string; metadata: ImageAsset; text: string };

const allowed = ["image/png", "image/jpeg"];
const maxBytes = 2 * 1024 * 1024;

export function imageRerankProfiles(capabilities: OperationCapability[] | undefined): ImageConstraint[] {
  return (capabilities ?? []).flatMap(({ kind, features, inputs }) =>
    kind === "rerank" && features?.includes("rerank_images") && inputs?.reference_image ? [inputs.reference_image] : []);
}

export function imageRerankFits(assets: RerankImage[], profiles: ImageConstraint[]) {
  return assets.length === 0 || profiles.some((profile) => assets.length <= profile.max_count
    && assets.every(({ metadata }) => profile.media_types.includes(metadata.content_type)
      && metadata.byte_length <= profile.max_bytes && (!profile.dimensions?.length
        || profile.dimensions.some(({ width, height }) => metadata.image_width === width && metadata.image_height === height))));
}

export function RerankImages({ scope, clientRef, images, profiles, disabled, onChange, onUploading }: {
  scope: ProjectScope; clientRef: string; images: RerankImage[]; profiles: ImageConstraint[]; disabled: boolean;
  onChange: (images: RerankImage[]) => void; onUploading: (uploading: boolean) => void;
}) {
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const accepted = allowed.filter((mime) => profiles.some(({ media_types }) => media_types.includes(mime)));
  const maxCount = Math.min(8, Math.max(0, ...profiles.map(({ max_count }) => max_count)));

  useEffect(() => () => active.current?.abort(), []);

  async function upload() {
    if (!file || active.current || disabled || images.length >= maxCount) return;
    if (!accepted.includes(file.type) || file.size < 1 || file.size > maxBytes
        || !profiles.some(({ media_types, max_bytes }) => media_types.includes(file.type) && file.size <= max_bytes)
        || images.reduce((total, image) => total + image.metadata.byte_length, file.size) > 2 * maxBytes) {
      setError("Choose an accepted PNG or JPEG within the selected model’s image limits.");
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    active.current = controller;
    onUploading(true);
    setBusy(true);
    setError("");
    try {
      const metadata = await comparisonApi.uploadAsset(scope, clientRef, file, signal);
      signal.throwIfAborted();
      if (parseRetentionDeadline(metadata.expires_at) <= Date.now()) throw new Error("The uploaded image has expired.");
      onChange([...images, { name: file.name, metadata, text: "" }]);
      setFile(undefined);
      if (picker.current) picker.current.value = "";
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) { setBusy(false); onUploading(false); }
    }
  }

  return <section aria-label="Rerank image documents" className="space-y-2 border border-border p-3">
    <h4 className="text-sm font-semibold">Image documents</h4>
    <p className="text-xs text-muted">Add scoped {accepted.includes("image/png") && accepted.includes("image/jpeg") ? "PNG or JPEG" : accepted.includes("image/png") ? "PNG" : "JPEG"} files after the text passages. Each file counts as one document.</p>
    {images.map(({ name, metadata, text }, index) => <div key={metadata.id} className="space-y-1.5 border-b border-border pb-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 wrap-anywhere font-medium">{name}</span>
        <Button type="button" size="sm" variant="ghost" disabled={disabled || busy} aria-label={`Remove image ${index + 1}`}
          onClick={() => onChange(images.filter((image) => image.metadata.id !== metadata.id))}>Remove</Button>
      </div>
      <label>Caption for image {index + 1} (optional)
        <Input aria-label={`Caption for image ${index + 1}`} maxLength={4_096} value={text} disabled={disabled || busy}
          onChange={(event) => onChange(images.map((image) => image.metadata.id === metadata.id ? { ...image, text: event.target.value } : image))} />
      </label>
    </div>)}
    {images.length < maxCount && <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1 text-xs font-medium">Image file
        <Input ref={picker} type="file" accept={accepted.join(",")} disabled={disabled || busy}
          onChange={(event) => { setFile(event.target.files?.[0]); setError(""); }} />
      </label>
      <Button type="button" size="sm" variant="outline" disabled={!file || disabled || busy} onClick={() => void upload()}>
        {busy ? "Uploading…" : "Upload image"}
      </Button>
    </div>}
    {error && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{error}</p>}
  </section>;
}
