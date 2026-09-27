"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_SECONDARY, BTN_XS } from "@/components/ui/styles";

export type ProductImageItem = { id: string; width: number; height: number; sizeBytes: number; sortOrder: number };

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
  // The photo whose Delete has been pressed once; a second press deletes it.
  const [armedId, setArmedId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Disarm on a timer as well as on blur: iPhone browsers never focus a tapped button, so blur
  // never fires there and the button would stay armed for any later stray tap.
  useEffect(() => {
    if (!armedId) return;
    const timer = setTimeout(() => setArmedId(null), 4000);
    return () => clearTimeout(timer);
  }, [armedId]);

  async function act(imageId: string, action: "delete" | "move_up" | "move_down" | "make_primary") {
    setArmedId(null);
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

  function remove(imageId: string) {
    if (armedId !== imageId) {
      setArmedId(imageId);
      return;
    }
    void act(imageId, "delete");
  }

  async function upload(fileList: FileList | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    setArmedId(null);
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

  const uploadDisabled = busy !== null || images.length >= maxImages;

  return (
    <div className="flex flex-col gap-3">
      {images.length === 0 ? (
        <p className="text-sm text-foreground-muted">
          No photos yet. Without a photo the bot can describe this product but cannot show it.
        </p>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap">
          {images.map((image, index) => (
            <li key={image.id} className="flex w-full min-w-0 flex-col gap-1.5 sm:w-40">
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
              {/* On phones a fixed grid: the arrows share a row, then Make primary and Delete get
                  a full row each, so Delete never sits beside Make primary. */}
              <div className="grid grid-cols-2 gap-1 sm:flex sm:flex-wrap">
                <button
                  type="button"
                  className={BTN_XS}
                  disabled={index === 0 || busy !== null}
                  onClick={() => act(image.id, "move_up")}
                  aria-label="Move earlier"
                >
                  ←
                </button>
                <button
                  type="button"
                  className={BTN_XS}
                  disabled={index === images.length - 1 || busy !== null}
                  onClick={() => act(image.id, "move_down")}
                  aria-label="Move later"
                >
                  →
                </button>
                <button
                  type="button"
                  className={cn(BTN_XS, "col-span-2")}
                  disabled={index === 0 || busy !== null}
                  onClick={() => act(image.id, "make_primary")}
                >
                  Make primary
                </button>
                <button
                  type="button"
                  className={cn(
                    BTN_XS,
                    "col-span-2 text-critical",
                    armedId === image.id && "border-critical bg-critical/10 hover:bg-critical/10",
                  )}
                  disabled={busy !== null}
                  onClick={() => remove(image.id)}
                  onBlur={() => setArmedId(null)}
                >
                  {armedId === image.id ? "Press again to delete" : "Delete"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm">
          {/* The real input is visually hidden, so its disabled state has to show on this stand-in. */}
          <span
            className={cn(
              BTN_SECONDARY,
              "mr-2",
              uploadDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
            )}
          >
            {busy === "upload" ? "Uploading…" : "Add photos"}
          </span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="sr-only"
            disabled={uploadDisabled}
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
        {/* wrap-anywhere: failures name the file, often one long unbroken name. */}
        {error && <span className="text-xs text-critical wrap-anywhere">{error}</span>}
      </div>
    </div>
  );
}
