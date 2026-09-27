"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, CellMeta } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import type { SupplierDto } from "@/lib/purchasing/dto";
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, LABEL } from "./ui";

type Draft = {
  name: string;
  contactName: string;
  phone: string;
  email: string;
  wechat: string;
  website: string;
  notes: string;
};

const EMPTY: Draft = { name: "", contactName: "", phone: "", email: "", wechat: "", website: "", notes: "" };

function toDraft(s: SupplierDto): Draft {
  return {
    name: s.name,
    contactName: s.contactName ?? "",
    phone: s.phone ?? "",
    email: s.email ?? "",
    wechat: s.wechat ?? "",
    website: s.website ?? "",
    notes: s.notes ?? "",
  };
}

function SupplierFields({ draft, onChange }: { draft: Draft; onChange: (patch: Partial<Draft>) => void }) {
  // Per instance: the create card and an edit row can be open at the same time.
  const id = useId();
  // autoComplete off throughout: these are the supplier's details, and autofill would offer the
  // admin's own name, phone and email.
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <label htmlFor={`${id}-name`} className={LABEL}>Company name *</label>
        <input
          id={`${id}-name`}
          className={INPUT}
          autoComplete="off"
          value={draft.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${id}-contact`} className={LABEL}>Contact person</label>
        <input
          id={`${id}-contact`}
          className={INPUT}
          autoComplete="off"
          value={draft.contactName}
          onChange={(e) => onChange({ contactName: e.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${id}-wechat`} className={LABEL}>WeChat</label>
        <input
          id={`${id}-wechat`}
          className={INPUT}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={draft.wechat}
          onChange={(e) => onChange({ wechat: e.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${id}-phone`} className={LABEL}>Phone</label>
        <input
          id={`${id}-phone`}
          className={INPUT}
          type="tel"
          autoComplete="off"
          value={draft.phone}
          onChange={(e) => onChange({ phone: e.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${id}-email`} className={LABEL}>Email</label>
        <input
          id={`${id}-email`}
          className={INPUT}
          type="email"
          autoComplete="off"
          value={draft.email}
          onChange={(e) => onChange({ email: e.target.value })}
        />
      </div>
      <div className="sm:col-span-2">
        <label htmlFor={`${id}-website`} className={LABEL}>Website / store link (Alibaba, 1688…)</label>
        <input
          id={`${id}-website`}
          className={INPUT}
          type="url"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={draft.website}
          onChange={(e) => onChange({ website: e.target.value })}
        />
      </div>
      <div className="sm:col-span-2">
        <label htmlFor={`${id}-notes`} className={LABEL}>Notes</label>
        <textarea
          id={`${id}-notes`}
          className={INPUT}
          rows={2}
          autoComplete="off"
          value={draft.notes}
          onChange={(e) => onChange({ notes: e.target.value })}
        />
      </div>
    </div>
  );
}

/**
 * A stored website — a full URL or a bare "shop.1688.com/…" — as an absolute http(s) link labelled
 * with just its hostname (the full URL used to set the Name column's width). Anything that doesn't
 * parse is shown as typed, unlinked.
 */
function websiteLink(raw: string): { href: string | null; label: string } {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return { href: url.href, label: url.hostname.replace(/^www\./, "") };
  } catch {
    return { href: null, label: raw };
  }
}

function draftToPayload(d: Draft) {
  return {
    name: d.name.trim(),
    contactName: d.contactName || null,
    phone: d.phone || null,
    email: d.email || null,
    wechat: d.wechat || null,
    website: d.website || null,
    notes: d.notes || null,
  };
}

/** Suppliers list with an inline create form and per-row inline edit / activate toggle. */
export function SupplierManager({ suppliers }: { suppliers: SupplierDto[] }) {
  const router = useRouter();
  const [creating, setCreating] = useState(suppliers.length === 0);
  const [createDraft, setCreateDraft] = useState<Draft>(EMPTY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(EMPTY);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(url: string, body: unknown, onOk: () => void) {
    setPending(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Failed.");
        return;
      }
      onOk();
      router.refresh();
    } catch {
      setError("Network error.");
    } finally {
      setPending(false);
    }
  }

  function create() {
    if (!createDraft.name.trim()) return setError("Company name is required.");
    send("/api/purchasing/suppliers", draftToPayload(createDraft), () => {
      setCreateDraft(EMPTY);
      setCreating(false);
    });
  }

  function saveEdit(id: string) {
    if (!editDraft.name.trim()) return setError("Company name is required.");
    send(`/api/purchasing/suppliers/${id}`, { action: "update", ...draftToPayload(editDraft) }, () => setEditingId(null));
  }

  function toggleActive(s: SupplierDto) {
    send(`/api/purchasing/suppliers/${s.id}`, { action: s.isActive ? "deactivate" : "activate" }, () => {});
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>New supplier</CardTitle>
          {!creating && (
            <button type="button" className={BTN_SECONDARY} onClick={() => setCreating(true)}>
              + Add supplier
            </button>
          )}
        </CardHeader>
        {creating && (
          <CardContent className="flex flex-col gap-3">
            <SupplierFields draft={createDraft} onChange={(patch) => setCreateDraft((d) => ({ ...d, ...patch }))} />
            <div className="flex items-center gap-2">
              <button type="button" disabled={pending} onClick={create} className={BTN_PRIMARY}>
                Save supplier
              </button>
              {suppliers.length > 0 && (
                <button type="button" disabled={pending} onClick={() => setCreating(false)} className={BTN_SECONDARY}>
                  Cancel
                </button>
              )}
            </div>
          </CardContent>
        )}
      </Card>

      {error && <p className="text-sm text-critical">{error}</p>}

      <Card>
        <CardHeader>
          <CardTitle>All suppliers</CardTitle>
        </CardHeader>
        <CardContent>
          {suppliers.length === 0 ? (
            <p className="text-sm text-foreground-muted">No suppliers yet. Add the factory or trader you buy from.</p>
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>Name</Th>
                  <Th hideBelow="md">Contact</Th>
                  <Th hideBelow="md">Reach</Th>
                  <Th hideBelow="md" className="text-right">Orders</Th>
                  <Th>Status</Th>
                  <Th className="text-right">Actions</Th>
                </Tr>
              </Thead>
              <Tbody>
                {suppliers.map((s) => (
                  <SupplierRow
                    key={s.id}
                    supplier={s}
                    editing={editingId === s.id}
                    editDraft={editDraft}
                    pending={pending}
                    onStartEdit={() => {
                      setEditingId(s.id);
                      setEditDraft(toDraft(s));
                      setError(null);
                    }}
                    onCancelEdit={() => setEditingId(null)}
                    onDraftChange={(patch) => setEditDraft((d) => ({ ...d, ...patch }))}
                    onSave={() => saveEdit(s.id)}
                    onToggleActive={() => toggleActive(s)}
                  />
                ))}
              </Tbody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function SupplierRow({
  supplier: s,
  editing,
  editDraft,
  pending,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSave,
  onToggleActive,
}: {
  supplier: SupplierDto;
  editing: boolean;
  editDraft: Draft;
  pending: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onDraftChange: (patch: Partial<Draft>) => void;
  onSave: () => void;
  onToggleActive: () => void;
}) {
  if (editing) {
    return (
      <Tr>
        <Td colSpan={6}>
          <div className="flex flex-col gap-3 py-1">
            <SupplierFields draft={editDraft} onChange={onDraftChange} />
            <div className="flex items-center gap-2">
              <button type="button" disabled={pending} onClick={onSave} className={BTN_PRIMARY}>
                Save
              </button>
              <button type="button" disabled={pending} onClick={onCancelEdit} className={BTN_SECONDARY}>
                Cancel
              </button>
            </div>
          </div>
        </Td>
      </Tr>
    );
  }
  const reach = [s.wechat && `WeChat ${s.wechat}`, s.phone, s.email].filter(Boolean).join(" · ");
  const site = s.website ? websiteLink(s.website) : null;
  const orders = s.purchaseOrderCount ?? 0;
  return (
    <Tr className={s.isActive ? undefined : "opacity-60"}>
      <Td>
        {/* Phones only: in a squeezed md+ table "anywhere" would split names mid-word. */}
        <p className="font-medium max-md:wrap-anywhere">{s.name}</p>
        {site && (
          // A one-track grid adds no minimum width, so on a phone a long hostname truncates inside
          // the column instead of widening it.
          <div className="grid grid-cols-1">
            {site.href ? (
              <a
                href={site.href}
                target="_blank"
                rel="noreferrer"
                title={s.website ?? undefined}
                className="block max-w-48 truncate text-xs text-accent hover:underline"
              >
                {site.label}
              </a>
            ) : (
              <span className="block max-w-48 truncate text-xs text-foreground-muted">{site.label}</span>
            )}
          </div>
        )}
        {/* Contact, Reach and Orders are hidden below md; their facts ride under the name, with the
            phone and email as tap-to-call / tap-to-mail links. */}
        <CellMeta className="wrap-anywhere">
          {s.contactName && <span>{s.contactName}</span>}
          {s.wechat && <span>WeChat {s.wechat}</span>}
          {s.phone && (
            <a href={`tel:${s.phone.replace(/\s+/g, "")}`} className="text-accent hover:underline">
              {s.phone}
            </a>
          )}
          {s.email && (
            <a href={`mailto:${s.email}`} className="text-accent hover:underline">
              {s.email}
            </a>
          )}
          <span>{orders} order{orders === 1 ? "" : "s"}</span>
        </CellMeta>
      </Td>
      <Td hideBelow="md">{s.contactName ?? "—"}</Td>
      <Td hideBelow="md" className="text-xs">{reach || "—"}</Td>
      <Td numeric mono hideBelow="md">
        {orders}
      </Td>
      <Td>
        <Badge variant={s.isActive ? "success" : "neutral"}>{s.isActive ? "Active" : "Inactive"}</Badge>
      </Td>
      <Td className="text-right text-xs">
        {/* Stacked and thumb-sized on phones, where the name column needs the width; the inline
            "Edit · Deactivate" from sm up. */}
        <div className="flex flex-col items-end sm:block">
          <button
            type="button"
            disabled={pending}
            onClick={onStartEdit}
            className="inline-flex min-h-9 items-center text-accent hover:underline sm:min-h-0"
          >
            Edit
          </button>
          <span className="mx-1 hidden text-foreground-muted sm:inline">·</span>
          <button
            type="button"
            disabled={pending}
            onClick={onToggleActive}
            className="inline-flex min-h-9 items-center text-foreground-muted hover:text-foreground sm:min-h-0"
          >
            {s.isActive ? "Deactivate" : "Activate"}
          </button>
        </div>
      </Td>
    </Tr>
  );
}
