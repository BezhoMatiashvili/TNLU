/**
 * Class strings shared by forms and actions — the app has no Input/Button components. Controls
 * get a thumb-sized minimum height below `sm` and keep their compact desktop size from `sm` up.
 * (Form text is pinned to 16px on phones in globals.css, so iOS doesn't zoom into focused fields.)
 */
export const INPUT =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent";
export const INPUT_SM =
  "w-full rounded-md border border-border bg-background px-2 py-2 text-sm outline-none focus:border-accent sm:py-1";
export const BTN_PRIMARY =
  "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-60 sm:min-h-0";
export const BTN_SECONDARY =
  "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium disabled:opacity-60 sm:min-h-0";
export const BTN_DANGER =
  "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border border-critical/40 bg-background px-3 py-1.5 text-sm font-medium text-critical disabled:opacity-60 sm:min-h-0";
/** Row-level actions: Save beside a count, Delivered/Cancel, photo controls. */
export const BTN_XS =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-border/40 disabled:opacity-50 sm:min-h-0 sm:px-2";
export const LABEL = "mb-1 block text-xs font-medium text-foreground-muted";
