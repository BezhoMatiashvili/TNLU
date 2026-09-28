import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { TIER_LABEL } from "@/lib/competitors/labels";
import { isUuidRef, parseMarkdown, type MdBlock, type MdInline } from "@/lib/competitors/markdown";

/**
 * Renders the advisor's markdown as React elements (never as an HTML string — see lib markdown.ts):
 * text is escaped by React, links are http(s) only, and `[[ad:<id>]]` becomes a chip with the ad's
 * thumbnail that opens its page. Works in server and client components (no hooks).
 */

export type AdRefInfo = { id: string; adArchiveId: string; advertiser: string; tier: string | null; source: string };

export function AdChip({ refId, info }: { refId: string; info?: AdRefInfo }) {
  const id = info?.id ?? (isUuidRef(refId) ? refId : null);
  if (!id) return <code className="rounded bg-border/40 px-1 text-xs">ad {refId}</code>;
  return (
    <Link
      href={`/competitors/ads/${id}`}
      className="mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-background py-0.5 pr-2 pl-0.5 align-middle text-xs font-medium hover:border-accent"
      title={info ? `${info.advertiser} · ${info.adArchiveId}` : "Open the ad"}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- session-gated thumbnail route, not a static asset */}
      <img src={`/api/competitors/media/${id}`} alt="" className="size-6 shrink-0 rounded-full bg-border/60 object-cover" loading="lazy" />
      <span className="truncate">{info ? (info.source === "own" ? "Our ad" : info.advertiser) : "Ad"}</span>
      {info?.tier && <span className="shrink-0 text-foreground-muted">· {TIER_LABEL[info.tier] ?? info.tier}</span>}
    </Link>
  );
}

function inline(nodes: MdInline[], refs: Record<string, AdRefInfo> | undefined, keyPrefix: string): ReactNode[] {
  return nodes.map((n, i) => {
    const key = `${keyPrefix}.${i}`;
    switch (n.type) {
      case "text":
        return n.text;
      case "strong":
        return <strong key={key} className="font-semibold">{inline(n.children, refs, key)}</strong>;
      case "em":
        return <em key={key}>{inline(n.children, refs, key)}</em>;
      case "code":
        return <code key={key} className="rounded bg-border/40 px-1 font-mono text-[0.85em]">{n.text}</code>;
      case "link":
        return (
          <a key={key} href={n.href} target="_blank" rel="noopener noreferrer nofollow" className="text-accent underline underline-offset-2 [overflow-wrap:anywhere]">
            {inline(n.children, refs, key)}
          </a>
        );
      case "ad":
        return <AdChip key={key} refId={n.ref} info={refs?.[n.ref]} />;
      case "br":
        return <br key={key} />;
    }
  });
}

const HEADING_CLASS: Record<number, string> = {
  1: "text-base font-semibold",
  2: "text-base font-semibold",
  3: "text-sm font-semibold",
  4: "text-sm font-semibold",
  5: "text-sm font-medium",
  6: "text-sm font-medium",
};

function block(b: MdBlock, refs: Record<string, AdRefInfo> | undefined, key: string): ReactNode {
  switch (b.type) {
    case "heading":
      return <p key={key} className={cn("mt-2 first:mt-0", HEADING_CLASS[b.level])}>{inline(b.children, refs, key)}</p>;
    case "paragraph":
      return <p key={key} className="[overflow-wrap:anywhere]">{inline(b.children, refs, key)}</p>;
    case "list": {
      const items = b.items.map((item, i) => {
        const k = `${key}.${i}`;
        // A single-paragraph item renders inline, without paragraph spacing.
        const only = item.length === 1 && item[0]!.type === "paragraph" ? item[0] : null;
        return (
          <li key={k} className="[overflow-wrap:anywhere]">
            {only && only.type === "paragraph" ? inline(only.children, refs, k) : <div className="flex flex-col gap-1">{item.map((c, j) => block(c, refs, `${k}.${j}`))}</div>}
          </li>
        );
      });
      return b.ordered ? (
        <ol key={key} start={b.start} className="flex list-decimal flex-col gap-1 pl-5">{items}</ol>
      ) : (
        <ul key={key} className="flex list-disc flex-col gap-1 pl-5">{items}</ul>
      );
    }
    case "table":
      return (
        <div key={key} className="scroll-shadow-x w-full overflow-x-auto overscroll-x-contain rounded-md border border-border">
          <table className="w-full border-collapse text-sm">
            <thead className="border-b border-border bg-border/30">
              <tr>
                {b.header.map((h, i) => (
                  <th key={i} className={cn("px-2 py-1.5 text-left text-xs font-medium text-foreground-muted", b.align[i] === "right" && "text-right", b.align[i] === "center" && "text-center")}>
                    {inline(h, refs, `${key}.h${i}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {b.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} className={cn("px-2 py-1.5 align-top", b.align[c] === "right" && "text-right tabular-nums", b.align[c] === "center" && "text-center")}>
                      {inline(cell, refs, `${key}.${r}.${c}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "code":
      return <pre key={key} className="overflow-x-auto rounded-md bg-border/40 p-2 font-mono text-xs whitespace-pre">{b.text}</pre>;
    case "quote":
      return (
        <blockquote key={key} className="flex flex-col gap-2 border-l-2 border-border pl-3 text-foreground-muted">
          {b.children.map((c, i) => block(c, refs, `${key}.${i}`))}
        </blockquote>
      );
    case "hr":
      return <hr key={key} className="border-border" />;
  }
}

export function AdvisorMarkdown({ text, adRefs, className }: { text: string; adRefs?: Record<string, AdRefInfo>; className?: string }) {
  const blocks = parseMarkdown(text);
  return <div className={cn("flex flex-col gap-2 text-sm leading-relaxed", className)}>{blocks.map((b, i) => block(b, adRefs, `b${i}`))}</div>;
}
