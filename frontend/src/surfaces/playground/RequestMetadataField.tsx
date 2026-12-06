import { Textarea } from "@/components/ui";
import { maxMetadataEditorCharacters } from "./requestLabels";

export function RequestMetadataField() {
  return <details className="space-y-2 border border-border p-3">
    <summary className="cursor-pointer text-sm font-medium">Request metadata</summary>
    <label className="block space-y-1.5 text-sm font-medium">Private labels (JSON)
      <Textarea name="metadata" rows={3} maxLength={maxMetadataEditorCharacters} spellCheck={false} className="font-mono"
        placeholder={'{"workflow":"review","version":"1"}'} />
    </label>
    <p className="text-xs text-muted">Attach up to 16 string labels. TokenCraft retains labels for up to one hour for authorized request readers. Avoid credentials and personal information.</p>
  </details>;
}
