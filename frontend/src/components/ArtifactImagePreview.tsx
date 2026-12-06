import { useEffect, useRef, useState } from "react";
import { Button, skeleton } from "@/components/ui";
import { API_BASE_URL } from "@/lib/api";
import { readArtifact, type ArtifactReference, type ArtifactRetryReason } from "@/lib/artifacts";
import { cn } from "@/lib/cn";

type Preview = { progress: "loading" | ArtifactRetryReason } | { source: string } | { error: string };

export function ArtifactImagePreview({ path, reference, contentType, alt, transparency = false, thumbnail = false }: {
  path: string; reference: ArtifactReference; contentType: string; alt: string; transparency?: boolean; thumbnail?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<Preview>({ progress: "loading" });
  const [revision, setRevision] = useState(0);
  const { byte_length, sha256 } = reference;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let source: string | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void readArtifact(API_BASE_URL + path, signal, (reason) => {
        if (!signal.aborted) setPreview({ progress: reason ?? "loading" });
      }, { byte_length, sha256 }, contentType).then((file) => {
        if (signal.aborted) return;
        source = URL.createObjectURL(file);
        setPreview({ source });
      }).catch((cause) => {
        if (signal.aborted) return;
        const error = cause instanceof DOMException && cause.name === "TimeoutError" ? "Reading the preview timed out."
          : cause instanceof Error && !(cause instanceof TypeError) ? cause.message
          : "Could not load the preview.";
        setPreview({ error });
      });
    }, { rootMargin: thumbnail ? "0px" : "1200px 0px" });
    if (container.current) observer.observe(container.current);
    return () => {
      observer.disconnect();
      controller.abort();
      if (source) URL.revokeObjectURL(source);
    };
  }, [path, byte_length, sha256, contentType, revision, thumbnail]);

  return <div ref={container} className={cn("bg-surface2", thumbnail && "h-full")}>
    {"source" in preview ? <img className={cn("w-full object-contain", thumbnail ? "h-full" : "max-h-80")} src={preview.source} alt={alt}
      style={transparency ? { backgroundImage: "conic-gradient(#fff 25%, #d1d5db 0 50%, #fff 0 75%, #d1d5db 0)", backgroundSize: "16px 16px" } : undefined}
      onError={() => setPreview({ error: "The image could not be displayed." })} />
      : "error" in preview && thumbnail ? <div className="grid h-full place-items-center p-1 text-center text-xs text-muted">
        <span role="status">Preview unavailable</span>
      </div> : "error" in preview ? <div className="space-y-2 p-3 text-sm">
        <p className="text-rose-600 dark:text-rose-300" role="alert">{preview.error}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => {
          setPreview({ progress: "loading" });
          setRevision((value) => value + 1);
        }}>Retry preview</Button>
      </div> : <div className={thumbnail ? cn(skeleton, "h-full") : "p-3 text-sm text-muted"} role="status">
        <span className={thumbnail ? "sr-only" : undefined}>
        {preview.progress === "busy" ? "Preview is busy. Retrying…"
          : preview.progress === "interrupted" ? "Connection interrupted. Retrying preview…" : "Loading preview…"}
        </span>
      </div>}
  </div>;
}
