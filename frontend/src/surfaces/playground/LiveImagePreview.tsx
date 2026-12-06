import { useEffect, useState } from "react";
import { ImageIcon, LoaderCircle } from "lucide-react";

import { verifyArtifact } from "@/lib/artifacts";
import { waitForDelay } from "@/lib/deadline";
import { gatewayResponse, withProject, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";

const maxBytes = 2 * 1024 * 1024;
const visibleForMs = 2 * 60 * 1000;

export function LiveImagePreview({ scope, id, clientRef }: {
  scope: ProjectScope;
  id: string;
  clientRef: string | null;
}) {
  const path = withProject(`/v1/images/${encodeURIComponent(id)}/preview`, scope.project_id, scope.account_id);
  const base = clientRef ? `${path}&client_ref=${encodeURIComponent(clientRef)}` : path;
  const [current, setCurrent] = useState<{ scope: string; sequence: number; url: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let url: string | undefined;
    let expiration: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(expiration);
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    setCurrent(undefined);

    async function watch() {
      let after = 0;
      while (after < 2) {
        const response = await gatewayResponse(`${base}&after=${after}`, {
          cache: "no-store", redirect: "error", signal,
        }, [404, 410, 429, 503]);
        if (response.status === 404 || response.status === 410) {
          void response.body?.cancel().catch(() => {});
          release();
          setCurrent(undefined);
          return;
        }
        if (response.status === 200) {
          const sequence = Number(response.headers.get("X-TokenCraft-Preview-Sequence"));
          if (Number.isInteger(sequence) && sequence > after && sequence <= 2) {
            const blob = await verifyArtifact(response, signal, undefined, "image/png", maxBytes);
            signal.throwIfAborted();
            release();
            url = URL.createObjectURL(blob);
            after = sequence;
            setCurrent({ scope: base, sequence, url });
            expiration = setTimeout(() => { release(); setCurrent(undefined); }, visibleForMs);
          } else {
            void response.body?.cancel().catch(() => {});
          }
        } else {
          void response.body?.cancel().catch(() => {});
        }
        if (after < 2) {
          await waitForDelay(Math.max(1000, parseRetryAfter(response.headers.get("Retry-After")) ?? 0), signal);
        }
      }
    }

    void watch().catch(() => {
      if (!signal.aborted) {
        release();
        setCurrent(undefined);
      }
    });
    return () => { controller.abort(); release(); };
  }, [base]);

  const frame = current?.scope === base ? current : undefined;
  return frame ? (
    <figure className="overflow-hidden rounded-xl border border-border bg-surface2/40">
      <img src={frame.url} alt="Partial image from the provider" className="mx-auto max-h-96 w-full object-contain" />
      <figcaption className="flex items-center gap-2 border-t border-border px-3 py-2 text-xs text-muted" aria-live="polite">
        <ImageIcon className="size-4 text-brand" aria-hidden />
        Live preview {frame.sequence} · Generating final image
      </figcaption>
    </figure>
  ) : (
    <p role="status" className="flex min-h-48 items-center justify-center gap-2 rounded-xl border border-dashed border-border text-sm">
      <LoaderCircle className="size-4 animate-spin text-brand motion-reduce:animate-none" aria-hidden />
      Generating image…
    </p>
  );
}
