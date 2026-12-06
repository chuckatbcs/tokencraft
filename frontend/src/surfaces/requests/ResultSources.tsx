import { ArrowUpRight } from "lucide-react";
import type { ChatSourceCitation } from "@/surfaces/comparison/api";

const unsafeDisplay = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const encoder = new TextEncoder();

function sourceUrl(source: unknown) {
  if (typeof source !== "string" || encoder.encode(source).length > 2048 || unsafeDisplay.test(source) || /[\s\\]/u.test(source)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(source)?.[1];
  if (!authority || authority.includes("@")) return;
  try {
    const url = new URL(source);
    if (["http:", "https:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password) return url;
  } catch {
    return;
  }
}

export function ResultSources({ text, citations }: { text: string; citations?: ChatSourceCitation[] }) {
  if (!Array.isArray(citations) || !citations.length || typeof text !== "string") return null;
  const characters = Array.from(text);
  const seen = new Set<string>();
  const sources = citations.slice(0, 16).flatMap((citation) => {
    if (!citation || typeof citation.title !== "string" || !citation.title.trim()
        || encoder.encode(citation.title).length > 256 || unsafeDisplay.test(citation.title)) return [];
    const { title, start_index: start, end_index: end } = citation;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > characters.length) return [];
    const url = sourceUrl(citation.url);
    if (!url) return [];
    const key = `${start}:${end}:${url.href}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const excerpt = characters.slice(start, Math.min(end, start + 160)).join("");
    return [{ title, url, excerpt: end - start > 160 ? `${excerpt}…` : excerpt, key }];
  });
  if (!sources.length) return null;

  return <section aria-label="Provider sources" className="space-y-2">
    <h3 className="text-sm font-semibold">Sources</h3>
    <ul className="grid gap-2 sm:grid-cols-2">
      {sources.map(({ key, title, url, excerpt }) => <li key={key} className="min-w-0 space-y-1 rounded-lg border border-border p-3">
        <a href={url.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
          className="inline-flex max-w-full items-start gap-1 text-sm font-medium text-brand hover:underline">
          <span className="wrap-break-word">{title}</span><ArrowUpRight aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        </a>
        <p className="wrap-break-word text-xs text-muted">{url.hostname}</p>
        <p className="line-clamp-2 wrap-break-word text-xs">{excerpt}</p>
      </li>)}
    </ul>
  </section>;
}
