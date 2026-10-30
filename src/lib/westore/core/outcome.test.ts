import { test } from "node:test";
import assert from "node:assert/strict";
import { readbackCandidates } from "./matching";
import { classifySendOutcome, reapDecision, type CartAfter, type Readback, type SubmitReplyLike } from "./outcome";

const REPLIES: [string, SubmitReplyLike | null][] = [
  ["no reply (timeout / network)", null],
  ["redirect", { kind: "redirect" }],
  ["form_error", { kind: "form_error", message: "ტელეფონი არასწორია" }],
  ["form_echo_no_error", { kind: "form_echo_no_error" }],
  ["login", { kind: "login" }],
  ["json ok", { kind: "json", message: "Order added" }],
  ["json refused", { kind: "json", message: "error" }],
  ["other (500, empty body)", { kind: "other" }],
];
const READBACKS: [string, Readback | null][] = [
  ["not read", null],
  ["found one", { kind: "found", westoreOrderIds: ["18224"] }],
  ["found two", { kind: "found", westoreOrderIds: ["18230", "18224"] }],
  ["found, but no ids", { kind: "found", westoreOrderIds: [] }],
  ["none", { kind: "none" }],
  ["failed", { kind: "failed", reason: "layout" }],
];
const CARTS: CartAfter[] = ["ours", "empty", "other", null];

const isFound = (r: Readback | null) => r?.kind === "found" && r.westoreOrderIds.length > 0;

test("every reply × read-back × cart: created exactly when a marker was found", () => {
  for (const reachedSubmit of [true, false]) {
    for (const [replyName, reply] of REPLIES) {
      for (const [readbackName, readback] of READBACKS) {
        for (const cartAfter of CARTS) {
          const label = `${reachedSubmit ? "after" : "before"} POST · ${replyName} · ${readbackName} · cart ${cartAfter}`;
          const outcome = classifySendOutcome({ reachedSubmit, reply, readback, cartAfter });
          assert.equal(outcome.kind === "created", isFound(readback), label);
        }
      }
    }
  }
});

test("before the POST, anything not found is failed_safe: nothing was posted", () => {
  for (const [replyName, reply] of REPLIES) {
    for (const [readbackName, readback] of READBACKS) {
      if (isFound(readback)) continue;
      for (const cartAfter of CARTS) {
        const outcome = classifySendOutcome({ reachedSubmit: false, reply, readback, cartAfter });
        assert.equal(outcome.kind, "failed_safe", `${replyName} · ${readbackName} · cart ${cartAfter}`);
      }
    }
  }
});

test("after the POST, failed_safe needs all three: Westore's form error, our lines still in the cart, a clean empty read-back", () => {
  for (const [replyName, reply] of REPLIES) {
    for (const [readbackName, readback] of READBACKS) {
      if (isFound(readback)) continue;
      for (const cartAfter of CARTS) {
        const label = `${replyName} · ${readbackName} · cart ${cartAfter}`;
        const outcome = classifySendOutcome({ reachedSubmit: true, reply, readback, cartAfter });
        const provablyNothing = reply?.kind === "form_error" && cartAfter === "ours" && readback?.kind === "none";
        assert.equal(outcome.kind, provablyNothing ? "failed_safe" : "unknown", label);
      }
    }
  }
});

test("a 500 with an empty body (the API's bug) and an empty read-back is unknown, never failed", () => {
  const outcome = classifySendOutcome({ reachedSubmit: true, reply: { kind: "other" }, readback: { kind: "none" }, cartAfter: "ours" });
  assert.equal(outcome.kind, "unknown");
  assert.equal(outcome.kind === "unknown" && outcome.reason, "not_found_yet");
});

test("a form error after which the cart is empty may be a success page: unknown", () => {
  const outcome = classifySendOutcome({
    reachedSubmit: true,
    reply: { kind: "form_error", message: "შეკვეთა დამატებულია" },
    readback: { kind: "none" },
    cartAfter: "empty",
  });
  assert.equal(outcome.kind, "unknown");
});

test("a proven refusal carries Westore's own words", () => {
  const outcome = classifySendOutcome({
    reachedSubmit: true,
    reply: { kind: "form_error", message: "ტელეფონი არასწორია" },
    readback: { kind: "none" },
    cartAfter: "ours",
  });
  assert.deepEqual(outcome, { kind: "failed_safe", reason: "refused_by_westore", message: "Westore-მა შეკვეთა არ მიიღო: ტელეფონი არასწორია" });
});

test("several marked cabinet orders: created on the lowest id (numerically), the rest flagged", () => {
  const outcome = classifySendOutcome({
    reachedSubmit: true,
    reply: null,
    readback: { kind: "found", westoreOrderIds: ["18224", "9999", "18230", "9999"] },
  });
  assert.deepEqual(outcome, { kind: "created", westoreOrderId: "9999", possibleDuplicates: ["18224", "18230"] });
});

test("an earlier attempt Westore cancelled is never the order a resend links to", () => {
  // Attempt 1 went unknown but made #18224, which was then cancelled in the cabinet; the owner
  // allowed a resend, and attempt 2 made #18230. Both comments carry TNLU #151. Linking the lower,
  // cancelled id would make the sync cancel the sale here while #18230 ships.
  const at = (iso: string) => new Date(iso);
  const rows = [
    { westoreOrderId: "18224", createdAt: at("2026-10-30T08:00:00Z"), statusId: 3, phoneDigits: "555000001", codGel: 250 },
    { westoreOrderId: "18230", createdAt: at("2026-10-30T10:01:00Z"), statusId: 1, phoneDigits: "555000001", codGel: 250 },
  ];
  const marked = new Set(["18224", "18230"]); // what view-order would show for each
  const read = readbackCandidates(rows, { phone: "555000001", sendStartedAt: at("2026-10-30T10:00:00Z"), codGel: 250 }, new Set());
  const outcome = classifySendOutcome({
    reachedSubmit: true,
    reply: null,
    readback: { kind: "found", westoreOrderIds: read.map((r) => r.westoreOrderId).filter((id) => marked.has(id)) },
  });
  assert.deepEqual(outcome, { kind: "created", westoreOrderId: "18230", possibleDuplicates: [] });
});

test("a marker found even before the POST (an earlier attempt went through) is created, not a resend", () => {
  const outcome = classifySendOutcome({ reachedSubmit: false, reply: null, readback: { kind: "found", westoreOrderIds: ["18224"] } });
  assert.deepEqual(outcome, { kind: "created", westoreOrderId: "18224", possibleDuplicates: [] });
});

test("before the POST the caller's reason is kept; after it, it is ignored", () => {
  const stop = { reason: "cart_not_empty", message: "კაბინეტში ვიღაც შეკვეთას აწყობს." };
  assert.deepEqual(classifySendOutcome({ reachedSubmit: false, reply: null, readback: null, preSubmitError: stop }), {
    kind: "failed_safe",
    reason: "cart_not_empty",
    message: "კაბინეტში ვიღაც შეკვეთას აწყობს.",
  });
  const plain = classifySendOutcome({ reachedSubmit: false, reply: null, readback: null });
  assert.equal(plain.kind === "failed_safe" && plain.reason, "interrupted_before_submit");
  const after = classifySendOutcome({ reachedSubmit: true, reply: null, readback: { kind: "none" }, preSubmitError: stop });
  assert.equal(after.kind, "unknown");
});

test("unknown says why, for the event log", () => {
  const reason = (reply: SubmitReplyLike | null, readback: Readback | null) => {
    const o = classifySendOutcome({ reachedSubmit: true, reply, readback, cartAfter: "other" });
    return o.kind === "unknown" ? o.reason : o.kind;
  };
  assert.equal(reason(null, { kind: "failed", reason: "layout" }), "readback_failed");
  assert.equal(reason({ kind: "redirect" }, null), "readback_failed");
  assert.equal(reason(null, { kind: "none" }), "no_reply");
  assert.equal(reason({ kind: "login" }, { kind: "none" }), "session_lost_at_submit");
  assert.equal(reason({ kind: "form_error" }, { kind: "none" }), "refusal_unconfirmed");
  assert.equal(reason({ kind: "redirect" }, { kind: "none" }), "not_found_yet");
});

test("reaping a dead process's send: failed before the submit phase, unknown from it on", () => {
  // No phase proves nothing: only precheck and cart say nothing was posted.
  assert.equal(reapDecision(null), "unknown");
  assert.equal(reapDecision(undefined), "unknown");
  assert.equal(reapDecision(""), "unknown");
  assert.equal(reapDecision("precheck"), "failed");
  assert.equal(reapDecision("cart"), "failed");
  assert.equal(reapDecision("submitting"), "unknown");
  assert.equal(reapDecision("readback"), "unknown");
  assert.equal(reapDecision("some_future_phase"), "unknown");
});
