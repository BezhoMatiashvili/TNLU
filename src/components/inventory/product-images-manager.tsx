"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";

export type ProductImageItem = { id: string; width: number; height: number; sizeBytes: number; sortOrder: number };

const BUTTON_CLASS =
  "rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-border/40 disabled:opacity-40";

/**
 * Gallery for one product. The first image is the one the bot sends by default, so
 * ordering matters and "Make primary" is the most important control here.
 */
export function ProductImagesManager({
  productId,
  images,
  maxImages,
}: {
  productId: string;
  images: ProductImageItem[];
  maxImages: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(imageId: string, action: "delete" | "move_up" | "move_down" | "make_primary") {
    setBusy(imageId);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`/api/products/${productId}/images/${imageId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed.");
        return;
      }
      router.refresh();
    } catch {
      setError("Network error — please try again.");
    } finally {
      setBusy(null);
    }
  }

  async function upload(fileList: FileList | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    setBusy("upload");
    setError(null);
    const failures: string[] = [];
    for (let index = 0; index < files.length; index += 1) {
      setStatus(`Uploading ${index + 1} of ${files.length}…`);
      const formData = new FormData();
      formData.append("file", files[index]);
      try {
        const res = await fetch(`/api/products/${productId}/images`, { method: "POST", body: formData });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          failures.push(`${files[index].name}: ${body.error ?? "upload failed"}`);
        }
      } catch {
        failures.push(`${files[index].name}: network error`);
      }
    }
    setBusy(null);
    setStatus(failures.length === 0 ? `Uploaded ${files.length} photo${files.length === 1 ? "" : "s"}.` : null);
    setError(failures.length > 0 ? failures.join("; ") : null);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {images.length === 0 ? (
        <p className="text-sm text-foreground-muted">
          No photos yet. Without a photo the bot can describe this product but cannot show it.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-3">
          {images.map((image, index) => (
            <li key={image.id} className="flex w-40 flex-col gap-1.5">
              <div className="relative overflow-hidden rounded-md border border-border bg-background">
                <Image
                  src={`/api/product-images/${image.id}?v=thumb`}
                  alt={`Photo ${index + 1}`}
                  width={image.width}
                  height={image.height}
                  unoptimized
                  className="aspect-square h-auto w-full object-cover"
                />
                {index === 0 && (
                  <Badge variant="accent" className="absolute left-1.5 top-1.5">
                    Primary
                  </Badge>
                )}
              </div>
              <p className="text-xs text-foreground-muted tabular-nums">
                {image.width}×{image.height} · {Math.max(1, Math.round(image.sizeBytes / 1024))} KB
              </p>
              <div className="flex flex-wrap gap-1">
                <button
                  className={BUTTON_CLASS}
                  disabled={index === 0 || busy !== null}
                  onClick={() => act(image.id, "move_up")}
                  aria-label="Move earlier"
                >
                  ←
                </button>
                <button
                  className={BUTTON_CLASS}
                  disabled={index === images.length - 1 || busy !== null}
                  onClick={() => act(image.id, "move_down")}
                  aria-label="Move later"
                >
                  →
                </button>
                <button
                  className={BUTTON_CLASS}
                  disabled={index === 0 || busy !== null}
                  onClick={() => act(image.id, "make_primary")}
                >
                  Make primary
                </button>
                <button
                  className={`${BUTTON_CLASS} text-critical`}
                  disabled={busy !== null}
                  onClick={() => act(image.id, "delete")}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm">
          <span className="mr-2 rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium">
            {busy === "upload" ? "Uploading…" : "Add photos"}
          </span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="sr-only"
            disabled={busy !== null || images.length >= maxImages}
            onChange={(e) => {
              void upload(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
        <span className="text-xs text-foreground-muted">
          {images.length} of {maxImages} · JPEG, PNG or WebP · resized to 1600px on upload
        </span>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    </div>
  );
}
