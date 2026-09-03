"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

const INPUT_CLASS =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent";
const LABEL_CLASS = "mb-1 block text-xs font-medium text-foreground-muted";

export type ProductFormValues = {
  id?: string;
  sku: string;
  name: string;
  nameKa: string;
  category: string;
  description: string;
  salePriceGel: string;
  aliases: string;
  isActive: boolean;
};

const EMPTY: ProductFormValues = {
  sku: "",
  name: "",
  nameKa: "",
  category: "",
  description: "",
  salePriceGel: "",
  aliases: "",
  isActive: true,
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

type Props =
  | { mode: "create" }
  | { mode: "edit"; initial: ProductFormValues & { id: string } };

/**
 * Create: posts the product as JSON, then uploads each chosen photo one request at a
 * time (so one bad file fails on its own), then navigates to the product's page.
 * Edit: posts an update and refreshes the server-rendered page around it.
 */
export function ProductForm(props: Props) {
  const router = useRouter();
  const [values, setValues] = useState<ProductFormValues>(props.mode === "edit" ? props.initial : EMPTY);
  const [skuTouched, setSkuTouched] = useState(props.mode === "edit");
  const [initialStock, setInitialStock] = useState("0");
  const [stockNote, setStockNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Object URLs are made when files are picked (not in an effect) and revoked when the
  // next pick replaces them; the handful that outlive the form are reclaimed on unload.
  function pickFiles(fileList: FileList | null) {
    previews.forEach((url) => URL.revokeObjectURL(url));
    const picked = Array.from(fileList ?? []).slice(0, 8);
    setFiles(picked);
    setPreviews(picked.map((file) => URL.createObjectURL(file)));
  }

  function update<K extends keyof ProductFormValues>(key: K, value: ProductFormValues[K]) {
    setValues((prev) => {
      const next = { ...prev, [key]: value };
      if (key === "name" && !skuTouched) next.sku = slugPreview(String(value));
      return next;
    });
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setStatus(null);
    setError(null);

    const payload = {
      sku: values.sku.trim(),
      name: values.name.trim(),
      nameKa: values.nameKa,
      category: values.category,
      description: values.description,
      salePriceGel: values.salePriceGel,
      aliases: values.aliases,
      isActive: values.isActive,
    };

    try {
      if (props.mode === "create") {
        const res = await fetch("/api/products", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, initialStock, stockNote }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(body.error ?? "Failed to save.");
          return;
        }
        const productId: string = body.product.id;

        const failures: string[] = [];
        for (let index = 0; index < files.length; index += 1) {
          setStatus(`Uploading photo ${index + 1} of ${files.length}…`);
          const formData = new FormData();
          formData.append("file", files[index]);
          const upload = await fetch(`/api/products/${productId}/images`, { method: "POST", body: formData });
          if (!upload.ok) {
            const uploadBody = await upload.json().catch(() => ({}));
            failures.push(`${files[index].name}: ${uploadBody.error ?? "upload failed"}`);
          }
        }
        if (failures.length > 0) {
          setError(`Product saved, but some photos failed — ${failures.join("; ")}`);
          setStatus(null);
          router.push(`/inventory/${productId}`);
          return;
        }
        router.push(`/inventory/${productId}`);
        router.refresh();
        return;
      }

      const res = await fetch(`/api/products/${props.initial.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update", ...payload }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed to save.");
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
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <label className={LABEL_CLASS} htmlFor="product-name">
            Name (as the bot will call it)
          </label>
          <input
            id="product-name"
            className={INPUT_CLASS}
            value={values.name}
            onChange={(e) => update("name", e.target.value)}
            required
            maxLength={200}
            placeholder="Solar-panel 4G PTZ camera"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="product-name-ka">
            Georgian name (optional)
          </label>
          <input
            id="product-name-ka"
            className={INPUT_CLASS}
            value={values.nameKa}
            onChange={(e) => update("nameKa", e.target.value)}
            maxLength={200}
            placeholder="მზის პანელიანი მბრუნავი 4G კამერა"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="product-sku">
            SKU — short stable handle the bot uses (lowercase, digits, hyphens)
          </label>
          <input
            id="product-sku"
            className={`${INPUT_CLASS} font-mono`}
            value={values.sku}
            onChange={(e) => {
              setSkuTouched(true);
              update("sku", e.target.value);
            }}
            required
            maxLength={64}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            placeholder="solar-4g-ptz"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="product-category">
            Category (optional)
          </label>
          <input
            id="product-category"
            className={INPUT_CLASS}
            value={values.category}
            onChange={(e) => update("category", e.target.value)}
            maxLength={80}
            placeholder="solar"
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="product-price">
            Price in GEL — what the bot quotes
          </label>
          <input
            id="product-price"
            className={`${INPUT_CLASS} tabular-nums`}
            type="number"
            inputMode="decimal"
            min={0}
            step="0.01"
            value={values.salePriceGel}
            onChange={(e) => update("salePriceGel", e.target.value)}
            required
            placeholder="220"
          />
        </div>
        {props.mode === "create" && (
          <div>
            <label className={LABEL_CLASS} htmlFor="product-stock">
              Units in stock right now
            </label>
            <div className="flex gap-2">
              <input
                id="product-stock"
                className={`${INPUT_CLASS} w-28 tabular-nums`}
                type="number"
                min={0}
                step={1}
                value={initialStock}
                onChange={(e) => setInitialStock(e.target.value)}
              />
              <input
                className={INPUT_CLASS}
                value={stockNote}
                onChange={(e) => setStockNote(e.target.value)}
                placeholder="Note for the stock ledger (optional)"
                maxLength={200}
              />
            </div>
          </div>
        )}
      </div>

      <div>
        <label className={LABEL_CLASS} htmlFor="product-description">
          Description — shown to the bot, keep it to what a customer needs to hear
        </label>
        <textarea
          id="product-description"
          className={`${INPUT_CLASS} min-h-20`}
          value={values.description}
          onChange={(e) => update("description", e.target.value)}
          maxLength={2000}
          placeholder="Solar powered with a SIM card — no mains power and no wiring needed."
        />
      </div>

      <div>
        <label className={LABEL_CLASS} htmlFor="product-aliases">
          Aliases — one per line: how customers actually write it (Georgian, Latin-letter
          Georgian, English). The bot matches messages against these.
        </label>
        <textarea
          id="product-aliases"
          className={`${INPUT_CLASS} min-h-24`}
          value={values.aliases}
          onChange={(e) => update("aliases", e.target.value)}
          placeholder={"mzis panelian kamera\nმზის კამერა\nsolar camera"}
        />
      </div>

      {props.mode === "create" && (
        <div>
          <label className={LABEL_CLASS} htmlFor="product-photos">
            Photos (JPEG, PNG or WebP, up to 8) — the bot sends the first one when a
            customer asks to see the product
          </label>
          <input
            id="product-photos"
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="block text-sm"
            onChange={(e) => pickFiles(e.target.files)}
          />
          {previews.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {previews.map((src, index) => (
                // eslint-disable-next-line @next/next/no-img-element -- local object URL preview, not an asset
                <img
                  key={src}
                  src={src}
                  alt={files[index]?.name ?? ""}
                  className="h-20 w-20 rounded-md border border-border object-cover"
                />
              ))}
            </div>
          )}
        </div>
      )}

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={values.isActive}
          onChange={(e) => update("isActive", e.target.checked)}
        />
        Active — the bot may offer this product
      </label>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className="w-fit rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-60"
        >
          {saving ? "Saving…" : props.mode === "create" ? "Create product" : "Save changes"}
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    </form>
  );
}
