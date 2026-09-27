"use client";

import type { ReactNode } from "react";

/**
 * Scrolls an element on the page into view. A button rather than an <a href="#id">: a bare
 * fragment link pushes a history entry the app router ignores, so after following it and then
 * any in-app link, Back changes the URL but leaves the old page on screen.
 */
export function ScrollToButton({
  targetId,
  block = "start",
  className,
  children,
}: {
  targetId: string;
  block?: ScrollLogicalPosition;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={() => document.getElementById(targetId)?.scrollIntoView({ block })}
      className={className}
    >
      {children}
    </button>
  );
}
