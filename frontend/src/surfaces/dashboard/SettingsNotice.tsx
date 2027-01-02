import type { ReactNode } from "react";

export type Notice = { tone: "ok" | "err"; text: string } | null;

export function NoticeRow({ notice }: { notice: Notice }): ReactNode {
  if (!notice) return null;
  return (
    <p
      className={
        notice.tone === "ok"
          ? "mt-3 rounded-lg bg-emerald-500/10 px-3 py-2 text-sm text-emerald-500"
          : "mt-3 rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-500"
      }
    >
      {notice.text}
    </p>
  );
}
