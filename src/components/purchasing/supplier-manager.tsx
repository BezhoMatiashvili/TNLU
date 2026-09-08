"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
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
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <label className={LABEL}>Company name *</label>
        <input className={INPUT} value={draft.name} onChange={(e) => onChange({ name: e.target.value })} />
      </div>
      <div>
        <label className={LABEL}>Contact person</label>
        <input className={INPUT} value={draft.contactName} onChange={(e) => onChange({ contactName: e.target.value })} />
      </div>
      <div>
        <label className={LABEL}>WeChat</label>
        <input className={INPUT} value={draft.wechat} onChange={(e) => onChange({ wechat: e.target.value })} />
      </div>
      <div>
        <label className={LABEL}>Phone</label>
        <input className={INPUT} value={draft.phone} onChange={(e) => onChange({ phone: e.target.value })} />
      </div>
      <div>
        <label className={LABEL}>Email</label>
        <input className={INPUT} type="email" value={draft.email} onChange={(e) => onChange({ email: e.target.value })} />
      </div>
      <div className="sm:col-span-2">
        <label className={LABEL}>Website / store link (Alibaba, 1688…)</label>
        <input className={INPUT} value={draft.website} onChange={(e) => onChange({ website: e.target.value })} />
      </div>
      <div className="sm:col-span-2">
        <label className={LABEL}>Notes</label>
        <textarea className={INPUT} rows={2} value={draft.notes} onChange={(e) => onChange({ notes: e.target.value })} />
      </div>
    </div>
  );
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
                  <Th>Contact</Th>
                  <Th>Reach</Th>
                  <Th className="text-right">Orders</Th>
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
  return (
    <Tr className={s.isActive ? undefined : "opacity-60"}>
      <Td>
        <p className="font-medium">{s.name}</p>
        {s.website && (
          <a href={s.website} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
            {s.website}
          </a>
        )}
      </Td>
      <Td>{s.contactName ?? "—"}</Td>
      <Td className="text-xs">{reach || "—"}</Td>
      <Td numeric mono>
        {s.purchaseOrderCount ?? 0}
      </Td>
      <Td>
        <Badge variant={s.isActive ? "success" : "neutral"}>{s.isActive ? "Active" : "Inactive"}</Badge>
      </Td>
      <Td className="text-right text-xs">
        <button type="button" disabled={pending} onClick={onStartEdit} className="text-accent hover:underline">
          Edit
        </button>
        <span className="mx-1 text-foreground-muted">·</span>
        <button type="button" disabled={pending} onClick={onToggleActive} className="text-foreground-muted hover:text-foreground">
          {s.isActive ? "Deactivate" : "Activate"}
        </button>
      </Td>
    </Tr>
  );
}
