import { useId, useMemo, useState } from "react";
import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";

type ContentPart = { type: string; text?: string };
export type RetainedChatMessage = {
  role: string;
  content?: string | ContentPart[] | null;
  tool_calls?: unknown[];
};

const encoder = new TextEncoder();
const count = new Intl.NumberFormat();
const textClass = "max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface2/60 p-3 font-mono text-xs leading-5 wrap-anywhere";

const roleColors = new Map([
  ["developer", "bg-violet-500"], ["system", "bg-sky-500"], ["user", "bg-brand-fill"],
  ["assistant", "bg-amber-500"], ["tool", "bg-emerald-600"],
]);
const attachmentNames = new Map([
  ["image_url", "Image attachment"], ["input_audio", "Audio attachment"], ["video_url", "Video attachment"],
  ["file", "File attachment"], ["asset", "Scoped asset attachment"],
]);

function describeMessages(messages: RetainedChatMessage[]) {
  const roleBytes = new Map<string, number>();
  let totalBytes = 0;
  const rows = messages.map(({ role, content, tool_calls }, index) => {
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
    const bytes = parts.reduce((total, part) => (
      part.type === "text" && typeof part.text === "string" ? total + encoder.encode(part.text).length : total
    ), 0);
    roleBytes.set(role, (roleBytes.get(role) ?? 0) + bytes);
    totalBytes += bytes;
    return { role, parts, bytes, position: index + 1, toolCalls: tool_calls?.length ?? 0 };
  });
  return { rows, roleBytes, totalBytes };
}

function messageCount(size: number) {
  return `${count.format(size)} ${size === 1 ? "message" : "messages"}`;
}

export function RetainedChatMessages({ messages }: { messages: RetainedChatMessage[] }) {
  const heading = useId();
  const [role, setRole] = useState<string | null>(null);
  const { rows, roleBytes, totalBytes } = useMemo(() => describeMessages(messages), [messages]);
  const filteredRows = role === null ? rows : rows.filter((entry) => entry.role === role);

  return <section aria-labelledby={heading} className="min-w-0 space-y-3">
    <div className="space-y-3 rounded-lg border border-border bg-surface2/50 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <h4 id={heading} className="text-sm font-semibold">Input breakdown</h4>
        <p className="text-xs tabular-nums text-muted">{messageCount(rows.length)} · {count.format(totalBytes)} UTF-8 text bytes</p>
      </div>
      {totalBytes > 0 && <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-sm bg-surface">
        {Array.from(roleBytes, ([name, bytes]) => bytes > 0 && <span key={name} className={roleColors.get(name) ?? "bg-muted"}
          style={{ flex: `${bytes} 1 0%` }} />)}
      </div>}
      <div role="group" aria-label="Filter messages by role" className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" variant={role === null ? "secondary" : "ghost"} aria-pressed={role === null}
          onClick={() => setRole(null)}>All roles</Button>
        {Array.from(roleBytes, ([name, bytes]) => <Button key={name} type="button" size="sm"
          variant={role === name ? "secondary" : "ghost"} aria-pressed={role === name} onClick={() => setRole(name)}>
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-sm", roleColors.get(name) ?? "bg-muted")} />
          <span className="max-w-32 truncate">{name}</span>
          <span className="tabular-nums">{count.format(bytes)} B</span>
        </Button>)}
      </div>
    </div>
    <p className="sr-only" role="status">Showing {messageCount(filteredRows.length)}</p>
    <ol aria-label="Input messages in request order" className="space-y-3">
      {filteredRows.map(({ role, parts, bytes, position, toolCalls }) => <li key={position} value={position} className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
          <h5 className="font-medium"><span className="text-muted">{position}.</span>{" "}<span className="capitalize">{role}</span></h5>
          <span className="tabular-nums text-muted">{count.format(bytes)} B{toolCalls > 0 && ` · ${count.format(toolCalls)} ${toolCalls === 1 ? "tool call" : "tool calls"}`}</span>
        </div>
        {parts.map((part, index) => part.type === "text" && typeof part.text === "string"
          ? <pre key={index} className={textClass}>{part.text}</pre>
          : <p key={index} className="rounded-lg border border-border p-3 text-xs text-muted">{attachmentNames.get(part.type) ?? "Non-text content"}</p>)}
        {parts.length === 0 && <p className="text-xs text-muted">No message text</p>}
      </li>)}
    </ol>
  </section>;
}

export function ChatText({ label, text }: { label: string; text: string }) {
  return <div>
    <h4 className="mb-1 text-xs font-medium capitalize">{label}</h4>
    <pre className={textClass}>{text}</pre>
  </div>;
}
