"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { cn, normalizeDecimalInput } from "@/lib/utils";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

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
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* autoComplete off on both names: this is a product, and autofill would offer the admin's own name. */}
        <div>
          <label className={LABEL} htmlFor="product-name">
            Name (as the bot will call it)
          </label>
          <input
            id="product-name"
            className={INPUT}
            autoComplete="off"
            value={values.name}
            onChange={(e) => update("name", e.target.value)}
            required
            maxLength={200}
            placeholder="Solar-panel 4G PTZ camera"
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="product-name-ka">
            Georgian name (optional)
          </label>
          <input
            id="product-name-ka"
            className={INPUT}
            autoComplete="off"
            value={values.nameKa}
            onChange={(e) => update("nameKa", e.target.value)}
            maxLength={200}
            placeholder="მზის პანელიანი მბრუნავი 4G კამერა"
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="product-sku">
            SKU — short stable handle the bot uses (lowercase, digits, hyphens)
          </label>
          {/* iOS would capitalise the first letter, which the lowercase-only pattern then rejects. */}
          <input
            id="product-sku"
            className={cn(INPUT, "font-mono")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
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
          <label className={LABEL} htmlFor="product-category">
            Category (optional)
          </label>
          <input
            id="product-category"
            className={INPUT}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={values.category}
            onChange={(e) => update("category", e.target.value)}
            maxLength={80}
            placeholder="solar"
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="product-price">
            Price in GEL — what the bot quotes
          </label>
          <input
            id="product-price"
            className={cn(INPUT, "tabular-nums")}
            type="text"
            inputMode="decimal"
            value={values.salePriceGel}
            onChange={(e) => update("salePriceGel", normalizeDecimalInput(e.target.value))}
            required
            pattern="[0-9]+(\.[0-9]{1,2})?"
            title="An amount like 220 or 219.50"
            placeholder="220"
          />
        </div>
        {props.mode === "create" && (
          <div>
            <label className={LABEL} htmlFor="product-stock">
              Units in stock right now
            </label>
            {/* Stacked on phones. From sm the count keeps a fixed width (shrink-0) and the note
                takes the rest — the class constant's w-full used to beat a plain w-28. */}
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="product-stock"
                className={cn(INPUT, "tabular-nums sm:w-28 sm:shrink-0")}
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                value={initialStock}
                onChange={(e) => setInitialStock(e.target.value)}
              />
              <input
                className={INPUT}
                aria-label="Note for the stock ledger"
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
        <label className={LABEL} htmlFor="product-description">
          Description — shown to the bot, keep it to what a customer needs to hear
        </label>
        <textarea
          id="product-description"
          className={cn(INPUT, "min-h-20")}
          value={values.description}
          onChange={(e) => update("description", e.target.value)}
          maxLength={2000}
          placeholder="Solar powered with a SIM card — no mains power and no wiring needed."
        />
      </div>

      <div>
        <label className={LABEL} htmlFor="product-aliases">
          Aliases — one per line: how customers actually write it (Georgian, Latin-letter
          Georgian, English). The bot matches messages against these.
        </label>
        {/* Latin-letter Georgian ("mzis panelian kamera") must be saved as typed; autocorrect
            would turn it into English words. */}
        <textarea
          id="product-aliases"
          className={cn(INPUT, "min-h-24")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={values.aliases}
          onChange={(e) => update("aliases", e.target.value)}
          placeholder={"mzis panelian kamera\nმზის კამერა\nsolar camera"}
        />
      </div>

      {props.mode === "create" && (
        <div>
          <label className={LABEL} htmlFor="product-photos">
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

      <label className="flex min-h-10 items-center gap-2 text-sm sm:min-h-0">
        <input
          type="checkbox"
          className="size-4 shrink-0"
          checked={values.isActive}
          onChange={(e) => update("isActive", e.target.checked)}
        />
        Active — the bot may offer this product
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={saving} className={cn(BTN_PRIMARY, "w-full sm:w-auto")}>
          {saving ? "Saving…" : props.mode === "create" ? "Create product" : "Save changes"}
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
        {/* wrap-anywhere: a failed upload names the file, often one long unbroken name. */}
        {error && <span className="text-xs text-critical wrap-anywhere">{error}</span>}
      </div>
    </form>
  );
}
