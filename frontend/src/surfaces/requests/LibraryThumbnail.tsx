import { useEffect, useRef, useState } from "react";
import { File, ImageIcon } from "lucide-react";
import { ArtifactImagePreview } from "@/components/ArtifactImagePreview";
import { skeleton } from "@/components/ui";
import { cn } from "@/lib/cn";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi, type ProviderResult } from "@/surfaces/comparison/api";

type Image = Extract<ProviderResult["result"], { images: unknown }>["images"][number];
type Preview = { deadline: number; label: string; image?: Image };
const rasterTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

// Browsing reads visible receipts in order and shares the gateway's retry hint across them.
export function createLibraryPreviewReader(scope: ProjectScope) {
  let pending = Promise.resolve();
  const backoff: GatewayReadBackoff = { current: undefined };
  return (id: string, cutoff: number, caller: AbortSignal) => {
    const read = pending.then(async (): Promise<Preview | undefined> => {
      caller.throwIfAborted();
      const remaining = Math.min(10_000, cutoff - Date.now());
      if (remaining <= 0) return;
      const signal = AbortSignal.any([caller, AbortSignal.timeout(Math.ceil(remaining))]);
      const payload = await readGatewayWithBackoff(() => comparisonApi.result(scope, id, signal), {
        backoff, expiresAt: performance.now() + remaining, signal,
      });
      const deadline = Math.min(cutoff, parseRetentionDeadline(payload.expires_at));
      if (deadline <= Date.now()) return;
      const result = payload.result;
      if ("images" in result && Array.isArray(result.images)) {
        const image = result.images.find((item) => item?.artifact && rasterTypes.has(item.content_type)
          && Number.isInteger(item.artifact.slot) && item.artifact.slot >= 0 && item.artifact.slot < 8);
        const count = result.images.length;
        return { deadline, image, label: count ? `${count} ${count === 1 ? "image" : "images"}` : "Image output" };
      }
      const label = "video" in result ? "Video output" : "audio" in result ? "Audio output"
        : "mesh" in result ? "3D output" : "text" in result ? "Text output" : "Inference output";
      return { deadline, label };
    });
    pending = read.then(() => undefined, () => undefined);
    return read;
  };
}

export function LibraryThumbnail({ id, scope, expiresAt, removed, model, grid, read }: {
  id: string; scope: ProjectScope; expiresAt?: string | null; removed: boolean;
  model: string; grid: boolean; read: ReturnType<typeof createLibraryPreviewReader>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<Preview>();
  const [failed, setFailed] = useState(false);
  const [elapsed, setElapsed] = useState(false);
  const cutoff = parseRetentionDeadline(expiresAt);
  const deadline = Math.min(cutoff, preview?.deadline ?? Infinity);
  const expired = elapsed || deadline <= Date.now();
  const available = !removed && !expired;

  useEffect(() => {
    if (removed || expired) return;
    return scheduleDeadline(deadline, () => setElapsed(true));
  }, [removed, expired, deadline]);

  useEffect(() => {
    if (!available || !container.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const observer = new IntersectionObserver((entries) => {
      if (signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void read(id, cutoff, signal).then((value) => {
        if (signal.aborted) return;
        if (value) setPreview(value);
        else setElapsed(true);
      }).catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    });
    observer.observe(container.current);
    return () => { observer.disconnect(); controller.abort(); };
  }, [available, cutoff, id, read]);

  const image = available ? preview?.image : undefined;
  const artifact = image?.artifact;
  const loading = available && !preview && !failed;
  const label = removed ? "Removed" : expired ? "Saved output" : failed ? "Preview unavailable" : preview?.label;

  return <div ref={container} className={cn("relative min-w-0 bg-surface2",
    grid ? "aspect-[16/10] w-full border-b border-border" : "m-2 size-16 shrink-0 border border-border sm:size-20")}>
    {image && artifact ? <>
      <ArtifactImagePreview path={withProject(`/v1/model-requests/${encodeURIComponent(id)}/artifacts/${artifact.slot}`, scope.project_id, scope.account_id)}
        reference={artifact} contentType={image.content_type} alt={`Output preview for ${model}`} thumbnail />
      {preview && grid && <span className="pointer-events-none absolute right-0 bottom-0 bg-surface/90 px-2 py-1 text-xs text-fg">
        {preview.label} · {image.width} × {image.height}
      </span>}
    </> : loading ? <div className={cn(skeleton, "h-full")} aria-hidden /> :
      <div className="flex h-full flex-col items-center justify-center gap-1 px-1 text-center text-xs text-muted">
        {preview?.label.includes("image") ? <ImageIcon className="size-4" aria-hidden /> : <File className="size-4" aria-hidden />}
        {label}
      </div>}
  </div>;
}
