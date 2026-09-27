"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { BTN_PRIMARY, BTN_XS, INPUT as INPUT_CLASS, LABEL as LABEL_CLASS } from "@/components/ui/styles";

const SMALL_BUTTON = BTN_XS;

/** An item the offer can be built from. Client-safe mirror of OfferPartChoice in lib/offers/offers.ts. */
export type PartChoice = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  salePriceGel: number;
  stockQty: number;
  isActive: boolean;
};

export type OfferFormValues = {
  sku: string;
  name: string;
  nameKa: string;
  description: string;
  salePriceGel: string;
  aliases: string;
  freeDelivery: boolean;
  isActive: boolean;
  parts: { productId: string; quantity: string }[];
};

const EMPTY: OfferFormValues = {
  sku: "",
  name: "",
  nameKa: "",
  description: "",
  salePriceGel: "",
  aliases: "",
  freeDelivery: true,
  isActive: true,
  parts: [
    { productId: "", quantity: "1" },
    { productId: "", quantity: "1" },
  ],
};

/** Mirrors slugify() in lib/inventory/products.ts so the preview matches what the server derives. */
function slugPreview(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function gel(amount: number): string {
  return `${Math.round(amount * 100) / 100} ₾`;
}

type Props =
  | { mode: "create"; choices: PartChoice[] }
  | { mode: "edit"; choices: PartChoice[]; offerId: string; initial: OfferFormValues };

/**
 * One form for creating and editing an offer: the fields a product has (they are the same
 * row underneath — see lib/sales/bundles.ts) plus what goes inside it and free delivery.
 * Everything stays editable; orders already booked keep the set they were sold with.
 */
export function OfferForm(props: Props) {
  const router = useRouter();
  const [values, setValues] = useState<OfferFormValues>(props.mode === "edit" ? props.initial : EMPTY);
  const [skuTouched, setSkuTouched] = useState(props.mode === "edit");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const byId = new Map(props.choices.map((choice) => [choice.id, choice]));

  function update<K extends keyof OfferFormValues>(key: K, value: OfferFormValues[K]) {
    setValues((prev) => {
      const next = { ...prev, [key]: value };
      if (key === "name" && !skuTouched) next.sku = slugPreview(String(value));
      return next;
    });
  }

  function updatePart(index: number, patch: Partial<OfferFormValues["parts"][number]>) {
    setValues((prev) => ({
      ...prev,
      parts: prev.parts.map((part, i) => (i === index ? { ...part, ...patch } : part)),
    }));
  }

  const chosen = values.parts.filter((part) => part.productId);
  const partsValue = chosen.reduce(
    (sum, part) => sum + (byId.get(part.productId)?.salePriceGel ?? 0) * (Number(part.quantity) || 0),
    0,
  );
  const sets = chosen.length
    ? Math.min(
        ...chosen.map((part) =>
          Math.floor(Math.max(0, byId.get(part.productId)?.stockQty ?? 0) / Math.max(1, Number(part.quantity) || 1)),
        ),
      )
    : 0;
  const price = Number(values.salePriceGel.replace(",", "."));

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setStatus(null);
    setError(null);

    const payload = {
      sku: values.sku.trim(),
      name: values.name.trim(),
      nameKa: values.nameKa,
      description: values.description,
      salePriceGel: values.salePriceGel,
      aliases: values.aliases,
      freeDelivery: values.freeDelivery,
      isActive: values.isActive,
      parts: chosen.map((part) => ({ productId: part.productId, quantity: Number(part.quantity) })),
    };

    try {
      const res = await fetch(props.mode === "create" ? "/api/offers" : `/api/offers/${props.offerId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(props.mode === "create" ? payload : { action: "update", ...payload }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed to save.");
        return;
      }
      if (props.mode === "create") {
        router.push(`/offers/${body.offer.id}`);
        router.refresh();
        return;
      }
      setStatus("Saved.");
      router.refresh();
    } catch {
      setError("Network error — please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2">
        <legend className={LABEL_CLASS}>What is in the offer — each set takes these from stock</legend>
        {props.mode === "edit" && (
          <p className="text-xs text-foreground-muted">
            Changing what is inside affects new orders only — orders already booked keep the set they were
            sold with, and cancelling one hands back exactly that.
          </p>
        )}
        {values.parts.map((part, index) => {
          const picked = byId.get(part.productId);
          return (
            <div key={index} className="flex flex-wrap items-center gap-2">
              <select
                aria-label={`Product ${index + 1}`}
                className={`${INPUT_CLASS} min-w-0 flex-1 basis-56`}
                value={part.productId}
                onChange={(e) => updatePart(index, { productId: e.target.value })}
              >
                <option value="">Choose a product…</option>
                {props.choices.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name} — {gel(choice.salePriceGel)} · {choice.stockQty} in stock
                    {choice.isActive ? "" : " · not sold alone"}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1 text-xs text-foreground-muted">
                ×
                <input
                  aria-label={`Quantity of product ${index + 1}`}
                  className={`${INPUT_CLASS} w-16 tabular-nums`}
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={part.quantity}
                  onChange={(e) => updatePart(index, { quantity: e.target.value })}
                />
              </label>
              {values.parts.length > 1 && (
                <button
                  type="button"
                  className={SMALL_BUTTON}
                  onClick={() => setValues((prev) => ({ ...prev, parts: prev.parts.filter((_, i) => i !== index) }))}
                >
                  Remove
                </button>
              )}
              {picked && !picked.isActive && (
                <span className="basis-full text-xs text-foreground-muted">
                  Not sold on its own — fine: it still goes out inside this offer.
                </span>
              )}
            </div>
          );
        })}
        {values.parts.length < 10 && (
          <button
            type="button"
            className={`${SMALL_BUTTON} w-fit`}
            onClick={() => setValues((prev) => ({ ...prev, parts: [...prev.parts, { productId: "", quantity: "1" }] }))}
          >
            + Add product
          </button>
        )}
        {chosen.length > 0 && (
          <p className="text-xs text-foreground-muted">
            Bought separately: {gel(partsValue)}
            {Number.isFinite(price) && price > 0 && partsValue > price ? ` · customer saves ${gel(partsValue - price)}` : ""}
            {" · "}
            {sets} complete {sets === 1 ? "set" : "sets"} in stock right now
          </p>
        )}
      </fieldset>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <label className={LABEL_CLASS} htmlFor="offer-name">
            Offer name (English, for this dashboard)
          </label>
          <input
            id="offer-name"
            className={INPUT_CLASS}
            value={values.name}
            onChange={(e) => update("name", e.target.value)}
            required
            maxLength={200}
            placeholder="Solar 4G camera + 64GB card kit"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="offer-name-ka">
            Georgian name — what the bot calls it
          </label>
          <input
            id="offer-name-ka"
            className={INPUT_CLASS}
            value={values.nameKa}
            onChange={(e) => update("nameKa", e.target.value)}
            maxLength={200}
            placeholder="მზის პანელიანი 4G კამერა + 64GB ბარათი"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="offer-price">
            Offer price in GEL — what the customer pays for the whole set
          </label>
          {/* Text, not type="number": an iPhone in a comma-decimal region (Georgia) offers
              only "," on the decimal pad, and WebKit silently empties a number field it can't
              parse as "en" — the price would vanish on save. A lone comma becomes a dot here,
              the same rule as normalizeDecimalInput in lib/utils, inlined so this file builds
              on its own. */}
          <input
            id="offer-price"
            className={`${INPUT_CLASS} tabular-nums`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            pattern="[0-9]+([.][0-9]{1,2})?"
            title="A price like 249 or 249.50"
            value={values.salePriceGel}
            onChange={(e) => {
              const raw = e.target.value.replace(/\s+/g, "");
              update("salePriceGel", raw.includes(".") ? raw : raw.replace(",", "."));
            }}
            required
            placeholder="249"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="offer-sku">
            SKU — short stable handle the bot books it under
          </label>
          <input
            id="offer-sku"
            className={`${INPUT_CLASS} font-mono`}
            value={values.sku}
            onChange={(e) => {
              setSkuTouched(true);
              update("sku", e.target.value);
            }}
            required
            maxLength={64}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            placeholder="solar-4g-sd64-kit"
          />
        </div>
      </div>

      <div>
        <label className={LABEL_CLASS} htmlFor="offer-description">
          What the bot may say about it — one or two sentences, facts only
        </label>
        <textarea
          id="offer-description"
          className={`${INPUT_CLASS} min-h-20`}
          value={values.description}
          onChange={(e) => update("description", e.target.value)}
          maxLength={2000}
          placeholder="კამერას საჩუქრად მოყვება 64GB მეხსიერების ბარათი, მიწოდება უფასოა."
        />
      </div>

      <div>
        <label className={LABEL_CLASS} htmlFor="offer-aliases">
          Extra search words — one per line (optional). The offer already matches the names of what is
          inside it.
        </label>
        <textarea
          id="offer-aliases"
          className={`${INPUT_CLASS} min-h-16`}
          value={values.aliases}
          onChange={(e) => update("aliases", e.target.value)}
          placeholder={"აქცია\nშეთავაზება\nsachukari"}
        />
      </div>

      <div className="flex flex-col gap-2">
        <label className="flex min-h-10 items-center gap-2 text-sm sm:min-h-0">
          <input type="checkbox" checked={values.freeDelivery} onChange={(e) => update("freeDelivery", e.target.checked)} />
          Free delivery — the bot tells customers delivery is included
        </label>
        <label className="flex min-h-10 items-center gap-2 text-sm sm:min-h-0">
          <input type="checkbox" checked={values.isActive} onChange={(e) => update("isActive", e.target.checked)} />
          Active — the bot offers it whenever a complete set is in stock
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className={BTN_PRIMARY}
        >
          {saving ? "Saving…" : props.mode === "create" ? "Create offer" : "Save changes"}
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    </form>
  );
}
