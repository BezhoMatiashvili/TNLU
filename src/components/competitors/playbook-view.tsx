import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { CopyButton } from "@/components/competitors/copy-button";
import { AdChip, type AdRefInfo } from "@/components/competitors/advisor-markdown";
import { ANGLE_LABEL, ARCHETYPE_LABEL, DRIVER_LABEL, GRADE_LABEL, GRADE_VARIANT, HOOK_DEVICE_LABEL, labelOf, humanize, type EvidenceGrade } from "@/lib/competitors/labels";
import type { Playbook } from "@/lib/competitors/taxonomy";
import type { LineCheck, PlaybookChecks } from "@/lib/competitors/advisor/playbook";

/**
 * The advisor's "how to win" guide for one product, as cards: market, evidence (k/n, grade, distinct
 * sources), strategy, ranked hooks with Jev scores and copy buttons, scripts as beat tables, the
 * visual brief, offer, placements, the A/B plan, what to avoid, caveats and truth warnings.
 */

type Checks = PlaybookChecks & { model?: string; costUsd?: number };

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        {aside}
      </div>
      {children}
    </section>
  );
}

function List({ items, className }: { items: string[]; className?: string }) {
  if (!items.length) return null;
  return <ul className={`flex list-disc flex-col gap-0.5 pl-5 text-sm ${className ?? ""}`}>{items.map((t, i) => <li key={i} className="[overflow-wrap:anywhere]">{t}</li>)}</ul>;
}

const kn = (k: number | null, n: number | null) => (k === null || n === null ? "—" : `${k}/${n}`);

function Scale({ label, value }: { label: string; value: number }) {
  const variant = value >= 2 ? "success" : value >= 1.5 ? "accent" : "warning";
  return <Badge variant={variant}>{label} {value.toFixed(1)}/3</Badge>;
}

function JevBadges({ check }: { check: LineCheck | undefined }) {
  if (!check) return null;
  const j = check.judgement;
  return (
    <div className="flex flex-wrap gap-1">
      {check.status === "regenerated" && <Badge variant="accent">rewritten after truth check</Badge>}
      {!j && <Badge variant="warning">not checked by Jev</Badge>}
      {j && (
        <>
          <Scale label="thumb-stop" value={j.thumbStop} />
          <Scale label="relevance" value={j.hookRelevance} />
          <Scale label="native Georgian" value={j.nativeGeorgianQuality} />
          <Badge variant={j.unsupportedClaim < 0.3 ? "success" : "warning"}>truth {Math.round((1 - j.unsupportedClaim) * 100)}%</Badge>
        </>
      )}
    </div>
  );
}

function Notes({ check }: { check: LineCheck | undefined }) {
  const notes = check?.notes ?? [];
  if (!notes.length) return null;
  return <p className="rounded-md bg-warning/10 px-2 py-1 text-xs text-warning">{notes.join(" · ")}</p>;
}

function AdIds({ ids, refs }: { ids: string[]; refs?: Record<string, AdRefInfo> }) {
  if (!ids.length) return null;
  return <span className="inline-flex flex-wrap gap-1">{ids.map((id) => <AdChip key={id} refId={id} info={refs?.[id]} />)}</span>;
}

export function PlaybookView({ playbook: p, checks, adRefs }: { playbook: Playbook; checks: Checks | null; adRefs?: Record<string, AdRefInfo> }) {
  const truthWarnings = [...(checks?.warnings ?? []), ...(checks?.dropped ?? []).map((d) => `Removed ${d.kind} "${d.text}": ${d.reason}`)];
  return (
    <div className="flex flex-col gap-3">
      <Section title={`Playbook · ${p.productSku}`} aside={<Badge variant={p.confidence === "high" ? "success" : p.confidence === "medium" ? "accent" : "warning"}>confidence {p.confidence}</Badge>}>
        <p className="text-sm [overflow-wrap:anywhere]">{p.summary}</p>
        {truthWarnings.length > 0 && (
          <div className="rounded-md bg-critical/10 px-2 py-1.5 text-xs text-critical">
            <p className="font-medium">Truth check</p>
            <List items={truthWarnings} className="text-xs" />
          </div>
        )}
      </Section>

      <Section title="Market">
        <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
          <div><span className="block text-xs text-foreground-muted">Competitor ads</span>{p.market.competitorAdsSeen}</div>
          <div><span className="block text-xs text-foreground-muted">Priced ads</span>{p.market.pricedAdsN}</div>
          <div><span className="block text-xs text-foreground-muted">Median price</span>{p.market.priceMedianGel !== null ? `${p.market.priceMedianGel} ₾` : "—"}</div>
          <div><span className="block text-xs text-foreground-muted">Range</span>{p.market.priceMinGel !== null ? `${p.market.priceMinGel}–${p.market.priceMaxGel} ₾` : "—"}</div>
        </div>
        {p.market.commonPatterns.length > 0 && (<><p className="text-xs font-medium text-foreground-muted">What most competitors do</p><List items={p.market.commonPatterns} /></>)}
        {p.market.whiteSpace.length > 0 && (<><p className="text-xs font-medium text-success">White space we can own</p><List items={p.market.whiteSpace} /></>)}
      </Section>

      {p.evidence.length > 0 && (
        <Section title="Evidence">
          <Table wrapperClassName="hidden md:block">
            <Thead>
              <Tr><Th>Finding</Th><Th>Source</Th><Th className="text-right">Winners</Th><Th className="text-right">Others</Th><Th className="text-right">Distinct</Th><Th>Strength</Th></Tr>
            </Thead>
            <Tbody>
              {p.evidence.map((e, i) => (
                <Tr key={i}>
                  <Td className="[overflow-wrap:anywhere]">{e.finding} <AdIds ids={e.exampleAdIds} refs={adRefs} /></Td>
                  <Td>{humanize(e.source)}</Td>
                  <Td numeric>{kn(e.winnersK, e.winnersN)}</Td>
                  <Td numeric>{kn(e.othersK, e.othersN)}</Td>
                  <Td numeric>{e.distinctSources ?? "—"}</Td>
                  <Td><Badge variant={GRADE_VARIANT[e.strength as EvidenceGrade]}>{GRADE_LABEL[e.strength as EvidenceGrade]}</Badge></Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
          <ul className="flex flex-col divide-y divide-border md:hidden">
            {p.evidence.map((e, i) => (
              <li key={i} className="flex flex-col gap-1 py-2 text-sm">
                <span className="[overflow-wrap:anywhere]">{e.finding}</span>
                <span className="flex flex-wrap items-center gap-2 text-xs text-foreground-muted">
                  <Badge variant={GRADE_VARIANT[e.strength as EvidenceGrade]}>{GRADE_LABEL[e.strength as EvidenceGrade]}</Badge>
                  {humanize(e.source)} · winners {kn(e.winnersK, e.winnersN)} · others {kn(e.othersK, e.othersN)}{e.distinctSources !== null ? ` · ${e.distinctSources} distinct` : ""}
                </span>
                <AdIds ids={e.exampleAdIds} refs={adRefs} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Strategy">
        <div className="flex flex-wrap gap-1">
          <Badge>{humanize(p.strategy.awarenessStage)}</Badge>
          <Badge>{labelOf(ANGLE_LABEL, p.strategy.primaryAngle)}</Badge>
          <Badge>{labelOf(DRIVER_LABEL, p.strategy.emotionalDriver)}</Badge>
          <Badge>{humanize(p.strategy.persona)}</Badge>
          <Badge>{humanize(p.strategy.useCase)}</Badge>
        </div>
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{p.strategy.positioning}</p>
        <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{p.strategy.why}</p>
      </Section>

      {p.hooks.length > 0 && (
        <Section title={`Hooks — ranked by Jev (${p.hooks.length})`}>
          <ol className="flex flex-col gap-3">
            {p.hooks.map((h, i) => {
              const check = checks?.hooks[i];
              return (
                <li key={i} className="flex flex-col gap-1.5 rounded-md border border-border p-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-foreground-muted">#{i + 1}</span>
                    <Badge variant="accent">{labelOf(HOOK_DEVICE_LABEL, h.device)}</Badge>
                  </div>
                  <p className="text-base font-medium [overflow-wrap:anywhere]" lang="ka">{h.lineKa}</p>
                  <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{h.lineEn}</p>
                  {h.onScreenTextKa && <p className="text-sm [overflow-wrap:anywhere]"><span className="text-xs text-foreground-muted">On screen: </span><span lang="ka">{h.onScreenTextKa}</span></p>}
                  <p className="text-sm [overflow-wrap:anywhere]"><span className="text-xs text-foreground-muted">First second: </span>{h.firstSecondVisual}</p>
                  <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{h.why} <AdIds ids={h.basedOnAdIds} refs={adRefs} /></p>
                  <JevBadges check={check} />
                  <Notes check={check} />
                  <div className="flex flex-wrap gap-2">
                    <CopyButton text={h.lineKa} label="Copy line" />
                    {h.onScreenTextKa && <CopyButton text={h.onScreenTextKa} label="Copy overlay" />}
                  </div>
                </li>
              );
            })}
          </ol>
        </Section>
      )}

      {p.scripts.map((s, si) => {
        const check = checks?.scripts[si];
        return (
          <Section key={si} title={`Script ${si + 1}: ${s.name}`} aside={<span className="text-xs text-foreground-muted">{s.lengthSec}s · {s.aspect} · {labelOf(ARCHETYPE_LABEL, s.archetype)}</span>}>
            <JevBadges check={check} />
            <Notes check={check} />
            <Table wrapperClassName="hidden md:block">
              <Thead>
                <Tr><Th>Time</Th><Th>Beat</Th><Th>Shot</Th><Th>On screen (KA)</Th><Th>Voice-over (KA / EN)</Th><Th>Audio / asset</Th></Tr>
              </Thead>
              <Tbody>
                {s.beats.map((b, i) => (
                  <Tr key={i}>
                    <Td className="whitespace-nowrap tabular-nums">{b.startSec}–{b.endSec}s</Td>
                    <Td>{humanize(b.purpose)}</Td>
                    <Td className="min-w-40 [overflow-wrap:anywhere]">{b.visual}</Td>
                    <Td className="[overflow-wrap:anywhere]" lang="ka">{b.onScreenTextKa ?? "—"}</Td>
                    <Td className="min-w-48 [overflow-wrap:anywhere]"><span lang="ka">{b.voKa ?? "—"}</span>{b.voEn && <span className="block text-xs text-foreground-muted">{b.voEn}</span>}</Td>
                    <Td className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{[b.audio, b.asset].filter(Boolean).join(" · ") || "—"}</Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
            <ol className="flex flex-col divide-y divide-border md:hidden">
              {s.beats.map((b, i) => (
                <li key={i} className="flex flex-col gap-1 py-2 text-sm">
                  <span className="text-xs text-foreground-muted">{b.startSec}–{b.endSec}s · {humanize(b.purpose)}</span>
                  <span className="[overflow-wrap:anywhere]">{b.visual}</span>
                  {b.onScreenTextKa && <span className="[overflow-wrap:anywhere]" lang="ka">▭ {b.onScreenTextKa}</span>}
                  {b.voKa && <span className="[overflow-wrap:anywhere]" lang="ka">🎙 {b.voKa}</span>}
                  {b.voEn && <span className="text-xs text-foreground-muted">{b.voEn}</span>}
                  {(b.audio || b.asset) && <span className="text-xs text-foreground-muted">{[b.audio, b.asset].filter(Boolean).join(" · ")}</span>}
                </li>
              ))}
            </ol>
            <div className="flex flex-col gap-1.5 rounded-md bg-border/30 p-2">
              <p className="text-xs text-foreground-muted">Primary text</p>
              <p className="text-sm whitespace-pre-line [overflow-wrap:anywhere]" lang="ka">{s.primaryTextKa}</p>
              <p className="text-xs text-foreground-muted">Headline · button</p>
              <p className="text-sm font-medium [overflow-wrap:anywhere]" lang="ka">{s.headlineKa} <Badge>{humanize(s.cta)}</Badge></p>
              <div className="flex flex-wrap gap-2">
                <CopyButton text={s.primaryTextKa} label="Copy text" />
                <CopyButton text={s.headlineKa} label="Copy headline" />
                <CopyButton text={s.beats.map((b) => b.voKa).filter(Boolean).join("\n")} label="Copy voice-over" />
              </div>
            </div>
            <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">Sound off: {s.captionsNote}</p>
            {s.claimsUsed.length > 0 && (
              <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">
                Claims: {s.claimsUsed.map((c) => `${c.claim} (${humanize(c.source)}${c.needsConfirmation ? ", needs confirmation" : ""})`).join(" · ")}
              </p>
            )}
          </Section>
        );
      })}

      <Section title="Visual brief">
        <div className="grid gap-3 sm:grid-cols-2">
          <div><p className="text-xs font-medium text-foreground-muted">Must show</p><List items={p.visualBrief.mustShow} /></div>
          <div><p className="text-xs font-medium text-foreground-muted">Shot list</p><List items={p.visualBrief.shotList} /></div>
          <div><p className="text-xs font-medium text-foreground-muted">Assets we have</p><List items={p.visualBrief.assetsWeHave} /></div>
          <div><p className="text-xs font-medium text-warning">To shoot</p><List items={p.visualBrief.assetsToShoot} /></div>
        </div>
        <p className="text-sm [overflow-wrap:anywhere]"><span className="text-xs text-foreground-muted">Setting: </span>{p.visualBrief.setting} · <span className="text-xs text-foreground-muted">Talent: </span>{p.visualBrief.talent}</p>
        {p.visualBrief.props.length > 0 && <p className="text-sm"><span className="text-xs text-foreground-muted">Props: </span>{p.visualBrief.props.join(", ")}</p>}
        {p.visualBrief.avoid.length > 0 && <p className="text-sm text-critical"><span className="text-xs">Avoid: </span>{p.visualBrief.avoid.join("; ")}</p>}
      </Section>

      <Section title="Offer and placements">
        <p className="text-sm">
          <span className="font-medium">{p.offer.recommended}</span>
          {p.offer.priceGel !== null && ` · ${p.offer.priceGel} ₾`} · {p.offer.showPriceInAd ? "show the price" : "don't show the price"}
        </p>
        <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{p.offer.whyShowOrHide}</p>
        <p className="text-sm [overflow-wrap:anywhere]">{p.offer.vsMarket}</p>
        <List items={p.offer.stack} />
        {p.offer.needsOwnerConfirmation.length > 0 && (
          <div className="rounded-md bg-warning/10 px-2 py-1.5 text-xs text-warning">
            <p className="font-medium">Not to be promised until you confirm</p>
            <List items={p.offer.needsOwnerConfirmation} className="text-xs" />
          </div>
        )}
        <p className="text-sm">
          {p.placements.aspect}{p.placements.lengthSec ? ` · ${p.placements.lengthSec}s` : ""} · {p.placements.placements.map(humanize).join(", ")}
        </p>
        <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{p.placements.rationale}</p>
      </Section>

      <Section title="A/B test to run first">
        <p className="text-sm [overflow-wrap:anywhere]">{p.abTest.hypothesis}</p>
        <p className="text-sm"><span className="text-xs text-foreground-muted">Change only: </span>{p.abTest.variable}</p>
        <ul className="flex flex-col gap-1 text-sm">{p.abTest.variants.map((v, i) => <li key={i} className="[overflow-wrap:anywhere]"><span className="font-medium">{v.name}:</span> {v.description}</li>)}</ul>
        <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
          <div><span className="block text-xs text-foreground-muted">Conversations / variant</span>{p.abTest.minConversationsPerVariant}</div>
          <div><span className="block text-xs text-foreground-muted">Budget / variant</span>{p.abTest.budgetPerVariant !== null ? `~$${p.abTest.budgetPerVariant}` : "—"}</div>
          <div><span className="block text-xs text-foreground-muted">Stop after</span>{p.abTest.maxDays} days</div>
          <div><span className="block text-xs text-foreground-muted">Metric</span>cost / conversation</div>
        </div>
        <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">Guardrail: {p.abTest.guardrail}</p>
        <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">Decision: {p.abTest.decisionRule}</p>
      </Section>

      {(p.avoid.length > 0 || p.caveats.length > 0 || (checks?.corrections.length ?? 0) > 0) && (
        <Section title="Avoid, caveats, corrections">
          <List items={p.avoid} className="text-critical" />
          <List items={p.caveats} className="text-foreground-muted" />
          {checks && checks.corrections.length > 0 && <List items={checks.corrections.map((c) => `Code corrected: ${c}`)} className="text-xs text-foreground-muted" />}
        </Section>
      )}
    </div>
  );
}
