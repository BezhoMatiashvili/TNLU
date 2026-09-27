/** Display labels shared by server pages and client components (no server imports here). */

export const TIER_LABEL: Record<string, string> = {
  winner: "Winner",
  average: "Average",
  loser: "Loser",
  new: "Too new",
};

export const TIER_VARIANT: Record<string, "success" | "neutral" | "critical" | "accent"> = {
  winner: "success",
  average: "neutral",
  loser: "critical",
  new: "accent",
};

export const PRODUCT_LABEL: Record<string, string> = {
  solar_4g: "Solar 4G",
  sim_4g: "4G / SIM",
  wifi_outdoor: "Wi-Fi outdoor",
  wifi_indoor: "Wi-Fi indoor",
  cctv_kit: "CCTV kit",
  dash_cam: "Dash cam",
  trail_cam: "Trail cam",
  hidden_mini: "Hidden / mini",
  doorbell: "Doorbell",
  other_camera: "Other camera",
  not_camera: "Not a camera",
};

export const FOCUS_LABEL: Record<string, string> = {
  camera_specialist: "Camera specialist",
  gadget_shop: "Gadget shop",
  electronics_retailer: "Electronics retailer",
  installer_service: "Installer",
  unrelated: "Unrelated",
};

export const PLATFORM_LABEL: Record<string, string> = {
  FACEBOOK: "Facebook",
  INSTAGRAM: "Instagram",
  MESSENGER: "Messenger",
  AUDIENCE_NETWORK: "Audience Network",
  WHATSAPP: "WhatsApp",
  THREADS: "Threads",
};

export const humanize = (key: string | null | undefined) => (key ? key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "—");
