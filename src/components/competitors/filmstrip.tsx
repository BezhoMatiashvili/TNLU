"use client";

import { useRef } from "react";

/**
 * The archived creative: a seekable video player (served with HTTP Range from the media archive)
 * above the key frames — tapping a frame jumps the video there. Without an archived video it shows
 * the thumbnail (or the archived image) and the frames alone.
 */
export function Filmstrip({
  adId,
  hasVideo,
  hasImage,
  hasThumb,
  frames,
}: {
  adId: string;
  hasVideo: boolean;
  hasImage: boolean;
  hasThumb: boolean;
  frames: { atSec: number }[];
}) {
  const video = useRef<HTMLVideoElement>(null);
  const seek = (t: number) => {
    const v = video.current;
    if (!v) return;
    v.currentTime = t;
    void v.play().catch(() => {});
  };
  const still = hasImage ? `/api/competitors/media/${adId}?file=image` : hasThumb ? `/api/competitors/media/${adId}` : null;
  return (
    <div className="flex flex-col gap-2">
      {hasVideo ? (
        <video
          ref={video}
          controls
          preload="metadata"
          playsInline
          poster={hasThumb ? `/api/competitors/media/${adId}` : undefined}
          src={`/api/competitors/media/${adId}?file=video`}
          className="max-h-[70vh] w-full rounded-md border border-border bg-black"
        />
      ) : still ? (
        // eslint-disable-next-line @next/next/no-img-element -- session-protected bytes route
        <img src={still} alt="" className="w-full rounded-md border border-border" />
      ) : (
        <div className="flex aspect-square w-full items-center justify-center rounded-md border border-border bg-border/40 text-sm text-foreground-muted">
          no creative stored
        </div>
      )}
      {frames.length > 0 && (
        <div className="grid grid-cols-3 gap-1 sm:grid-cols-6 lg:grid-cols-3">
          {frames.map((f, i) => (
            <button
              key={i}
              type="button"
              onClick={() => seek(f.atSec)}
              disabled={!hasVideo}
              className="flex flex-col gap-0.5 rounded focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default"
              aria-label={`Jump to ${f.atSec} seconds`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- session-protected bytes route */}
              <img src={`/api/competitors/media/${adId}?frame=${i}`} alt="" className="w-full rounded border border-border" />
              <span className="text-center text-[11px] text-foreground-muted tabular-nums">{f.atSec}s</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
