// One Westore status sync, now: asks the RUNNING app to do it (POST /api/sales/westore/sync with
// the internal token) and prints the result. It never syncs in-process: the app holds the one
// cabinet session, the in-flight send set and the sync guard, and a second process would log in
// beside it (possibly logging it out) and could reap the app's live sends as "dead".
//
// Usage: npx tsx scripts/westore-sync-once.ts        (DASHBOARD_URL defaults to http://127.0.0.1:3000)
import "dotenv/config";

const BASE_URL = process.env.DASHBOARD_URL ?? "http://127.0.0.1:3000";
/** The route waits up to 50 s before answering "running"; this leaves it room. */
const TIMEOUT_MS = 90_000;

type Summary = {
  status?: string;
  error?: string | null;
  reason?: string | null;
  syncRunId?: string | null;
  applyEnabled?: boolean | null;
  counts?: Record<string, number>;
  warnings?: string[];
  retryAfterSeconds?: number;
  joined?: boolean;
  note?: string;
  /** With "throttled": the run that started under a minute ago. */
  last?: Summary | null;
};

async function main() {
  const token = process.env.INTERNAL_API_TOKEN;
  if (!token) {
    console.error("INTERNAL_API_TOKEN is not set (it lives in .env next to the app).");
    process.exit(1);
  }

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/api/sales/westore/sync`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-api-token": token },
      body: "{}",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error(`Could not reach the app at ${BASE_URL} — is it running? (${err instanceof Error ? err.message : String(err)})`);
    process.exit(1);
  }
  const body = (await res.json().catch(() => null)) as Summary | null;
  if (!res.ok || !body) {
    console.error(`The app answered HTTP ${res.status}${body?.error ? `: ${body.error}` : ""}.`);
    process.exit(1);
  }

  switch (body.status) {
    case "throttled":
      console.log(`A sync started under a minute ago; try again in ${body.retryAfterSeconds ?? 60} s. Its result:`);
      printSummary(body.last ?? null);
      break;
    case "running":
      console.log(body.note ?? "The sync is still running in the app.");
      break;
    case "skipped":
      console.log(`Skipped: ${body.reason === "cabinet_disabled" ? 'this server may not talk to Westore (WESTORE_CABINET is not "1")' : "Westore isn't connected (Settings)"}.`);
      break;
    default:
      printSummary(body);
  }
  process.exit(body.status === "error" ? 1 : 0);
}

function printSummary(s: Summary | null) {
  if (!s) return;
  console.log(`${s.status === "success" ? "✅" : "❌"} Westore sync ${s.status}${s.joined ? " (joined a run already in progress)" : ""}${s.syncRunId ? ` · SyncRun ${s.syncRunId}` : ""}`);
  if (s.error) console.log(`   ${s.error}`);
  if (s.applyEnabled === false) console.log("   westore_sync_apply is OFF: TNLU orders were not changed (would_apply events only).");
  const c = s.counts ?? {};
  const line = (label: string, keys: string[]) => {
    const parts = keys.filter((k) => (c[k] ?? 0) > 0).map((k) => `${k} ${c[k]}`);
    if (parts.length) console.log(`   ${label}: ${parts.join(", ")}`);
  };
  line("tracked", ["tracked", "listed", "lookedUp", "viewed"]);
  line("changes", ["statusChanges", "applied", "wouldApply", "closed", "attention"]);
  line("sends", ["reaped", "unknownChecked", "resolved"]);
  line("cabinet orders", ["commentsRead", "autoLinked", "suggestions", "unlinked"]);
  for (const w of s.warnings ?? []) console.log(`   warning: ${w}`);
}

void main();
