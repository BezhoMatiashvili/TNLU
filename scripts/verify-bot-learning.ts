import { randomUUID } from "node:crypto";

/**
 * Database-level proof of the learner's guarantees (src/lib/botLearning), on the throwaway Postgres
 * only. No .env is loaded, the model is a scripted fake, and fetch is replaced before anything
 * loads so that any network call throws: nothing here can reach Meta, a model or a customer.
 *
 *  1. A seeded chat yields one scan and one waiting card whose quotes are the stored texts;
 *     the customer's name and phone number never reach the model.
 *  2. A second run does nothing; a late message with an older time is examined alone.
 *  3. Neither kind of broadcast is examined (sent through the bot's path without a reply-log row;
 *     sent by Claude's send_message, logged in write_action_log).
 *  4. A sitting younger than 20 minutes waits.
 *  5. A test chat and a website chat are skipped.
 *  6. An approved lesson is what the prompt reads, and the prompt of a reply really carries it
 *     (buildSystemPrompt: the whole-shop answer after the FAQs, a product's under its own facts);
 *     a retired one is not.
 *  7. Approving „30-50 ლარი“ is refused, then accepted after an edit.
 *  8. The budget refusal fires.
 *  9. Replace retires the old lesson in the same transaction.
 * 10. Two approvals at once resolve cleanly.
 * 11. A model that cites a customer's line as the owner's evidence is dropped.
 * 12. A lessons read that throws still yields a prompt, without lessons. The loader's own half (it
 *     never throws) is in src/lib/botLearning/run.test.ts.
 * 13. Approving over a conflict (override, with a note of at least 5 characters): over an FAQ and
 *     over the owner's own instructions it goes live and the note starts "Approved over"; over a rule
 *     of the bot's code it is refused, alone or beside the owner's instructions; a 4-character note is
 *     refused; a lesson approved that way can be reworded afterwards; two such approvals at once
 *     leave one active lesson, counted once in the budget, and no error.
 * 14. What the review of 7 Nov found, in real SQL: a waiting or rejected card is not what the prompt
 *     reads; what the learner spent more than 24 hours ago is not in today's cap; a card the owner
 *     rejected is counted, not offered again, even with automatic lessons on; a lesson that goes live
 *     next to another it contradicts marks that one too; an approval over an FAQ records what the FAQ
 *     says; a stale tab's approval is refused; a sitting that failed three times under an older
 *     prompt is examined again; the Home To-do row lists exactly the waiting cards.
 * 15. What the second review found, in real SQL: two cards of one sitting that say the opposite are written with
 *     ids of the store's own choosing and a pointer to each other, so the first approval leaves the second one a
 *     refusal; a waiting card reworded into the reverse of a lesson in use is refused at approval; a card made from
 *     an owner reply older than 3 days waits with a note even with automatic lessons on and a passing second check.
 * Also: a "ready" card goes live only with automatic lessons on and a passing second check; a
 * failing call is tried three times; two saves of one sitting write one scan; the two switches.
 *
 * Fixtures are tagged and removed afterwards; nothing else in the database is touched.
 *
 *   DATABASE_URL=postgresql://postgres:verify@127.0.0.1:55999/tnlu_verify npx tsx scripts/verify-bot-learning.ts
 *   (or …/tnlu_verify_learn, the second throwaway database: no other URL is accepted)
 */

/**
 * The only two databases this script may run against: the shared throwaway one, and a second one
 * for an engineer working next to the person who owns the first (two scripts on one database would
 * count each other's rows). Nothing else is accepted, whatever the environment says.
 */
const THROWAWAY_URLS = [
  "postgresql://postgres:verify@127.0.0.1:55999/tnlu_verify",
  "postgresql://postgres:verify@127.0.0.1:55999/tnlu_verify_learn",
] as const;
const tag = `learn-vfy-${randomUUID().slice(0, 8)}`;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

async function main() {
  if (!THROWAWAY_URLS.some((url) => url === process.env.DATABASE_URL)) {
    throw new Error(`Refusing to run: DATABASE_URL must be exactly one of the throwaway databases (${THROWAWAY_URLS.join(" or ")}).`);
  }
  // No model key may be in this process, and nothing may leave it.
  for (const key of Object.keys(process.env)) {
    if (/^(ANTHROPIC|OPENROUTER|BOT_LEARNING|META_|COMPETITOR_)/.test(key)) delete process.env[key];
  }
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`unexpected network call to ${new URL(url).hostname}`);
  }) as typeof fetch;

  const { prisma } = await import("../src/lib/db");
  const { learnFromOwnerReplies, BOT_LEARNING_SYNC_TYPE } = await import("../src/lib/botLearning/run");
  const store = await import("../src/lib/botLearning/store");
  const { formatGeneralLessons, lessonChars, lessonLinesBySku, MAX_ACTIVE_LESSON_CHARS } = await import("../src/lib/botLearning/core/format");
  const { CODE_RULES, OWNER_INSTRUCTIONS_RULE, PROMPT_VERSION } = await import("../src/lib/botLearning/core/prompt");
  const { sourceFingerprint } = await import("../src/lib/botLearning/core/fingerprint");
  const { LearningModelError } = await import("../src/lib/botLearning/model");
  const { buildSystemPrompt } = await import("../src/lib/bot/context");
  const { setStockCount } = await import("../src/lib/sales/stock");
  const { BOT_LEARNING_KEY, readBotLearningToggle, saveBotLearningToggle } = await import("../src/lib/botLearning/toggle");
  type ExtractFn = import("../src/lib/botLearning/run").ExtractFn;
  type ExtractInput = Parameters<ExtractFn>[0];
  type Candidate = import("../src/lib/botLearning/core/schema").LessonCandidate;
  type Snapshot = import("../src/lib/botLearning/core/prompt").KnowledgeSnapshot;

  const MIN = 60_000;
  const NOW = new Date();
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const SKU = `${tag}-solar`;
  const snapshot: Snapshot = {
    faqs: [{ n: 1, q: "მიწოდება", a: "მოგაწვდით 2-3 სამუშაო დღეში." }],
    ownerInstructions: null,
    products: [{ sku: SKU, name: "Verify solar camera", nameKa: "მზის პანელიანი სატესტო კამერა", aliases: [], kind: "item", priceGel: 250, facts: "Outdoor camera.", contents: [], family: SKU, accessory: false }],
    rules: [...CODE_RULES],
  };

  // A stale "running" row of this script (a crashed earlier run) would make every claim stand down.
  await prisma.syncRun.updateMany({
    where: { syncType: BOT_LEARNING_SYNC_TYPE, status: "running" },
    data: { status: "error", finishedAt: new Date(), errorMessage: "closed by verify-bot-learning" },
  });
  const keepToggle = await prisma.appSetting.findUnique({ where: { key: BOT_LEARNING_KEY } });
  // Section 14 writes the FAQs for one check and puts them back at once; the finally block does it too if a check threw first.
  const keepFaqs = await prisma.appSetting.findUnique({ where: { key: "bot_faqs" } });
  let faqsTouched = false;
  const restoreFaqs = async () => {
    await prisma.appSetting.deleteMany({ where: { key: "bot_faqs" } });
    if (keepFaqs) await prisma.appSetting.create({ data: { key: "bot_faqs", value: keepFaqs.value as never } });
    faqsTouched = false;
  };

  const conversationIds: string[] = [];
  const syncRunIds: string[] = [];
  const solar = await prisma.product.create({ data: { sku: SKU, name: "Verify solar camera", nameKa: "მზის პანელიანი სატესტო კამერა", salePriceGel: 250 } });

  async function chat(conversationId: string, opts: { platform?: string; participantName?: string } = {}) {
    await prisma.conversation.create({
      data: { conversationId, pageId: "verify-page-1", platform: opts.platform ?? "facebook", participantName: opts.participantName ?? "Lali Beridze", updatedTime: NOW, rawJson: {} },
    });
    conversationIds.push(conversationId);
    return conversationId;
  }
  async function say(conversationId: string, senderType: string, messageText: string | null, at: Date, messageId = `${tag}-m-${randomUUID()}`) {
    // rawJson is empty on purpose: nothing the learner decides may depend on it.
    await prisma.message.create({ data: { messageId, conversationId, senderType, messageText, createdTime: at, rawJson: {} } });
    return messageId;
  }
  /** A chat opened from an ad, a customer question, and the owner's answer `quietMin` minutes ago. */
  async function ownerChat(name: string, ownerLines: string[], quietMin = 60, opts: { conversationId?: string; platform?: string } = {}) {
    const conversationId = await chat(opts.conversationId ?? `${tag}:${name}`, opts);
    const base = ago((quietMin + 30) * MIN);
    await say(conversationId, "page_human", "Lali Beridze replied to an ad.", base);
    await say(conversationId, "page_human", "გამარჯობა Lali! 👋 მზის პანელიანი სატესტო კამერა", new Date(base.getTime() + 1_000));
    const customer = await say(conversationId, "customer", "ადგილზე უნდა ვცხოვრობდე? ჩემი ნომერია 599 12 34 56, Lali", new Date(base.getTime() + 5 * MIN));
    const owner: string[] = [];
    for (const [i, line] of ownerLines.entries()) owner.push(await say(conversationId, "page_human", line, new Date(ago(quietMin * MIN).getTime() + i * 5_000)));
    return { conversationId, customer, owner };
  }

  const calls: ExtractInput[] = [];
  /** A model that proposes one lesson from the examined lines, unless `script` says otherwise. */
  const model = (script: (input: ExtractInput) => { lessons: Partial<Candidate>[]; ignored?: { ownerLines: number[]; reason: "courtesy"; note: string }[] } = () => ({ lessons: [{}] })): ExtractFn =>
    async (input) => {
      calls.push(input);
      const targets = input.window.lines.filter((line) => line.target).map((line) => line.n);
      const customerLine = input.window.lines.filter((line) => line.who === "customer").map((line) => line.n).pop() ?? null;
      const scripted = script(input);
      return {
        model: "fake-model",
        costUsd: 0.01,
        data: {
          ignored: scripted.ignored ?? [],
          lessons: scripted.lessons.map((over) => ({
            question: "კამერა მუდმივად დამტენზე შეიძლება იყოს შეერთებული?",
            answer: "კამერას მზის პანელზე ან დამტენზე შეაერთებთ და დატოვებთ: შუქი თუ არ იქნება, ბატარეაზე იმუშავებს.",
            sku: SKU,
            skuEvidenceLine: 2,
            kind: "fact" as const,
            ownerLines: targets,
            customerLine,
            botLine: null,
            relation: "no_bot_answer" as const,
            ownerAddsContent: true,
            touches: [],
            timeLimited: false,
            customerSpecific: false,
            alreadyKnown: { where: "none" as const, ref: null },
            conflicts: [],
            sameAsLessonId: null,
            confidence: 0.9,
            ...over,
          })),
        },
      };
    };
  const learn = async (ids: string[], over: Partial<Parameters<typeof learnFromOwnerReplies>[0]> = {}) => {
    const result = await learnFromOwnerReplies({
      limit: 8,
      now: NOW,
      conversationIds: ids,
      snapshotImpl: async () => snapshot,
      extractImpl: model(),
      autoApply: false,
      dailyCapUsd: 1_000,
      log: { warn: () => undefined, error: console.error },
      ...over,
    });
    if (result.syncRunId) syncRunIds.push(result.syncRunId);
    return result;
  };
  const scansOf = (conversationId: string) => prisma.botLessonScan.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });
  const lessonsOf = (conversationId: string) => prisma.botLesson.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });

  try {
    // ── 1. one scan, one waiting card, quotes from the rows ──
    console.log("1. a seeded chat");
    const L1 = "მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ";
    const L2 = "თუ შუქი არ იქნება კამერა ბატარეაზე იმუშავებს";
    const a = await ownerChat("a", [L1, L2]);
    const first = await learn([a.conversationId]);
    const aScans = await scansOf(a.conversationId);
    const aLessons = await lessonsOf(a.conversationId);
    check("one scan, keyed by the first owner message, covering both", aScans.length === 1 && aScans[0].turnKey === a.owner[0] && aScans[0].ownerMessageIds.join() === a.owner.join() && aScans[0].outcome === "lesson", JSON.stringify(aScans));
    check("one waiting card in the ready lane", aLessons.length === 1 && aLessons[0].status === "pending" && aLessons[0].lane === "ready" && aLessons[0].sku === SKU, JSON.stringify(aLessons.map((l) => [l.status, l.lane, l.risks])));
    check("the owner's quote is the stored text, not the model's", aLessons[0]?.ownerQuote === `${L1} / ${L2}` && aLessons[0]?.ownerMessageIds.join() === a.owner.join(), aLessons[0]?.ownerQuote);
    check("the customer's name and phone are masked in the card and never reached the model", aLessons[0]?.customerQuote === "ადგილზე უნდა ვცხოვრობდე? ჩემი ნომერია [number], [customer]" && !calls[0].user.includes("599") && !/Lali|Beridze/.test(calls[0].user), calls[0].user.slice(0, 300));
    check("the run counted it and cost what the model reported", first.examined === 1 && first.lessons === 1 && first.costUsd === 0.01 && Number(aScans[0]?.costUsd) === 0.01, JSON.stringify([first.examined, first.lessons, first.costUsd]));
    const syncRow = first.syncRunId ? await prisma.syncRun.findUnique({ where: { id: first.syncRunId } }) : null;
    check("one sync_run row of type bot_learning, closed, with the spend", syncRow?.syncType === "bot_learning" && syncRow.status === "success" && (syncRow.rawLog as { usd?: number } | null)?.usd === 0.01, JSON.stringify(syncRow));

    // ── 2. idempotent; a late older message alone ──
    console.log("2. a second run, and a late message");
    const before = calls.length;
    const second = await learn([a.conversationId]);
    check("a second run examines nothing and calls no model", second.candidates === 0 && calls.length === before && (await scansOf(a.conversationId)).length === 1);
    const lateAt = new Date((await prisma.message.findUniqueOrThrow({ where: { messageId: a.owner[0] } })).createdTime.getTime() + 2_000);
    const late = await say(a.conversationId, "page_human", "შუქის შემთხვევაში და დაიმუხტება თავისით", lateAt);
    await learn([a.conversationId], { extractImpl: model(() => ({ lessons: [], ignored: [] })) });
    const afterLate = await scansOf(a.conversationId);
    const lateCall = calls[calls.length - 1];
    check("the late message is a scan of its own", afterLate.length === 2 && afterLate.some((s) => s.turnKey === late && s.ownerMessageIds.join() === late), JSON.stringify(afterLate.map((s) => s.ownerMessageIds)));
    check("...examined alone, the earlier lines as context", lateCall.window.lines.filter((l) => l.target).length === 1 && lateCall.window.lines.filter((l) => l.who === "owner" && !l.target).length === 2);

    // ── 3. broadcasts ──
    console.log("3. broadcasts");
    const b = await chat(`${tag}:b`);
    await say(b, "customer", "ფასი?", ago(5 * 60 * MIN));
    await say(b, "page_bot", "გამარჯობა 😊 თქვენთვის სპეციალური ფასდაკლება გვაქვს: მხოლოდ 220 ₾", ago(4 * 60 * MIN));
    const mcpText = "გამარჯობა 😊 მხოლოდ დღეს გვაქვს ფასდაკლება: სულ რაღაც 220 ₾";
    const mcpId = await say(b, "page_human", mcpText, ago(3 * 60 * MIN));
    await prisma.writeActionLog.create({
      data: { actor: "mcp", actionType: "send_message_recipient", targetType: "conversation", targetId: `${tag}:${b}`, adAccountId: "page:verify-page-1", requestedPayload: { tag, conversationId: b, text: mcpText }, metaResponse: { messageId: mcpId }, status: "success", dryRun: false, confirmed: true },
    });
    const broadcastRun = await learn([b]);
    check("neither broadcast is a sitting", broadcastRun.candidates === 0 && broadcastRun.waiting === 0 && (await scansOf(b)).length === 0, JSON.stringify([broadcastRun.candidates, broadcastRun.waiting]));

    // ── 4. a fresh sitting waits ──
    console.log("4. a sitting younger than 20 minutes");
    const fresh = await ownerChat("fresh", ["ისე იჭერს როგორც ტელეფონი იჭერს ხოლმე"], 19);
    const early = await learn([fresh.conversationId]);
    check("it waits", early.candidates === 0 && early.waiting === 1 && (await scansOf(fresh.conversationId)).length === 0, JSON.stringify([early.candidates, early.waiting]));
    const onTime = await learn([fresh.conversationId], { now: new Date(NOW.getTime() + 2 * MIN), extractImpl: model(() => ({ lessons: [] })) });
    check("and is examined once 20 minutes have passed", onTime.examined === 1);

    // ── 5. test and website chats ──
    console.log("5. a test chat and a website chat");
    const testChat = await ownerChat("t", ["სატესტო პასუხი რომელიც არასდროს უნდა ვისწავლოთ"], 60, { conversationId: `verify-${tag}-test` });
    const webChat = await ownerChat("w", ["ვებსაიტის ჩატის პასუხი რომელიც არ ითვლება"], 60, { conversationId: `${tag}:site`, platform: "website" });
    const skipped = await learn([testChat.conversationId, webChat.conversationId]);
    check("both are skipped", skipped.candidates === 0 && skipped.waiting === 0, JSON.stringify([skipped.candidates, skipped.waiting]));

    // ── 11. a customer's line as owner evidence ──
    console.log("11. a customer's line cited as the owner's");
    const forged = await ownerChat("forged", ["დიახ გარანტია აქვს რა თქმა უნდა მეგობარო"]);
    await learn([forged.conversationId], {
      extractImpl: model((input) => ({
        lessons: [{ ownerLines: input.window.lines.filter((l) => l.who === "customer").map((l) => l.n), answer: "კამერას ხუთწლიანი გარანტია აქვს." }],
      })),
    });
    const forgedScan = (await scansOf(forged.conversationId))[0];
    const forgedItems = (forgedScan?.items ?? []) as { action: string; reason: string }[];
    check("no card is made; the scan says why", (await lessonsOf(forged.conversationId)).length === 0 && forgedItems[0]?.reason === "no_owner_evidence" && forgedScan.outcome === "ignored", JSON.stringify(forgedItems));
    check("...and the owner's line is still recorded as examined", forgedItems.some((item) => item.reason === "not_cited"));

    // ── automatic lessons ──
    console.log("automatic lessons");
    const CLEAN = { supported: true, addedClaims: [], generalizes: true, staleRisk: false, wrongProductRisk: false, note: "ok" };
    // Not "…ესეც კარგად დაიჭერს" ("this one too"): since R2-LEARN-2 that word is "this one", which the word list holds back for the owner.
    const auto = await ownerChat("auto", ["სიგნალს ისე იჭერს როგორც ტელეფონი, ტელეფონი თუ კარგად იჭერს კამერაც კარგად დაიჭერს"]);
    const autoAnswer = "სიგნალს ისე იჭერს, როგორც ტელეფონი: ტელეფონი თუ კარგად იჭერს, კამერაც კარგად დაიჭერს.";
    const autoRun = await learn([auto.conversationId], {
      autoApply: true,
      extractImpl: model(() => ({ lessons: [{ question: "სიგნალს კარგად იჭერს?", answer: autoAnswer }] })),
      generaliseImpl: async () => ({ data: CLEAN, model: "fake-model", costUsd: 0.005 }),
    });
    const autoLesson = (await lessonsOf(auto.conversationId))[0];
    check("ready + automatic on + the second check passes → live, decided by auto", autoRun.activated === 1 && autoLesson?.status === "active" && autoLesson.decidedBy === "auto" && autoLesson.decidedAt !== null, JSON.stringify([autoRun.activated, autoLesson?.status, autoLesson?.lane, autoLesson?.risks]));
    check("the second check's cost is on the scan row", Number((await scansOf(auto.conversationId))[0]?.costUsd) === 0.015);
    const held = await ownerChat("held", ["ღამით ფერადად ხედავს და პროჟექტორსაც ანთებს თავისით"]);
    await learn([held.conversationId], {
      autoApply: true,
      extractImpl: model(() => ({ lessons: [{ question: "ღამით როგორ ხედავს?", answer: "ღამით ფერადად ხედავს და პროჟექტორსაც ანთებს." }] })),
      generaliseImpl: async () => ({ data: { ...CLEAN, wrongProductRisk: true, note: "could be the other camera" }, model: "fake-model", costUsd: 0.005 }),
    });
    const heldLesson = (await lessonsOf(held.conversationId))[0];
    check("the second check says no → it stays a waiting card, with the reason", heldLesson?.status === "pending" && heldLesson.lane === "ready" && heldLesson.decisionNote === "Not applied automatically: could be the other camera", JSON.stringify([heldLesson?.status, heldLesson?.decisionNote]));

    // ── retries ──
    console.log("a failing call");
    const flaky = await ownerChat("flaky", ["ორივე ლინზა მუშაობს ერთდროულად და ტელეფონში ჩანს"]);
    const failing: ExtractFn = async () => Promise.reject(new LearningModelError("lessons: did not match", false, 0.002));
    for (let i = 0; i < 3; i++) await learn([flaky.conversationId], { extractImpl: failing });
    const flakyScan = (await scansOf(flaky.conversationId))[0];
    check("tried three times, each try counted and paid", flakyScan?.outcome === "error" && flakyScan.attempts === 3 && Number(flakyScan.costUsd) === 0.006, JSON.stringify([flakyScan?.outcome, flakyScan?.attempts, Number(flakyScan?.costUsd)]));
    const fourth = await learn([flaky.conversationId], { extractImpl: failing });
    check("then left alone", fourth.candidates === 0);
    const outage = await ownerChat("outage", ["კამერა წვიმაშიც მუშაობს და თოვლშიც უპრობლემოდ"]);
    const down = await learn([outage.conversationId], { extractImpl: async () => Promise.reject(new LearningModelError("Anthropic API error 401", true)) });
    check("the model unreachable: the run fails, the sitting is not counted as tried", /401/.test(down.error ?? "") && (await scansOf(outage.conversationId)).length === 0);

    // ── one sitting saved twice ──
    console.log("two saves of one sitting");
    const twice = await chat(`${tag}:twice`);
    const write = { turnKey: `${tag}-twice-key`, conversationId: twice, ownerMessageIds: [`${tag}-twice-key`], turnAt: ago(60 * MIN), outcome: "ignored" as const, items: [], creates: [], repeats: [], model: null, costUsd: 0.001, promptVersion: 1 };
    const saves = await Promise.all([store.saveScan(write), store.saveScan(write)]);
    check("one is written, the other stands down", saves.filter((s) => s.saved).length === 1 && (await scansOf(twice)).length === 1, JSON.stringify(saves));
    const overlapping = await store.saveScan({ ...write, turnKey: `${tag}-twice-other`, ownerMessageIds: [`${tag}-twice-other`, `${tag}-twice-key`] });
    check("a sitting that shares a message with an examined one is not saved again", overlapping.saved === false);

    // ── 6–10. reviewing ──
    console.log("6. approve and retire");
    const seedScan = await prisma.botLessonScan.create({ data: { turnKey: `${tag}-seed`, conversationId: `${tag}:seed`, ownerMessageIds: [], turnAt: NOW, outcome: "lesson" } });
    conversationIds.push(`${tag}:seed`);
    let seeded = 0;
    const seed = (over: { question?: string; answer?: string; sku?: string | null; lane?: string; conflicts?: unknown } = {}) =>
      prisma.botLesson.create({
        data: {
          lane: over.lane ?? "needs_ok",
          question: over.question ?? `კითხვა ნომერი ${++seeded} სატესტო გაკვეთილისთვის?`,
          answer: over.answer ?? "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
          sku: over.sku ?? null,
          kind: "fact",
          scanId: seedScan.id,
          conversationId: `${tag}:seed`,
          ownerQuote: "ვიდეო ინსტრუქციაა ქართულ ენაზე",
          relation: "bot_did_not_know",
          confidence: 0.9,
          ...(over.conflicts ? { conflicts: over.conflicts as never } : {}),
        },
      });
    const mine = async () => (await store.listActiveLessonsForPrompt()).filter((lesson) => lesson.question.includes("სატესტო") || lesson.sku === SKU);
    const general = await seed({ question: "ინსტრუქცია მოყვება სატესტო კამერას?" });
    const product = await seed({ question: "სატესტო კამერას ხრახნები მოყვება?", answer: "დიახ, ხრახნებიც მოყვება.", sku: SKU });
    // MUT-1: the one filter that keeps a waiting card out of every customer's prompt, in real SQL. Both cards are
    // still waiting here: the prompt reads neither of them, whatever lane they are in.
    const waitingPrompt = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
    check(
      "waiting cards are not what the prompt reads: neither seeded card is in it",
      !(await mine()).some((l) => l.id === general.id || l.id === product.id) && !waitingPrompt.includes("Q: ინსტრუქცია მოყვება სატესტო კამერას?") && !waitingPrompt.includes("სატესტო კამერას ხრახნები მოყვება?"),
      JSON.stringify((await mine()).map((l) => l.question)),
    );
    await store.reviewLesson({ id: general.id, action: "approve", actor: "owner" });
    const approved = await store.reviewLesson({ id: product.id, action: "approve", actor: "owner", note: "checked" });
    check("approved: active, with who and when", approved.lesson.status === "active" && approved.lesson.decidedBy === "owner" && approved.lesson.decidedAt !== null && approved.lesson.decisionNote === "checked");
    const active = await mine();
    check("the prompt reads both, each in its place", (formatGeneralLessons(active) ?? "").includes("Q: ინსტრუქცია მოყვება სატესტო კამერას?\nA: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.") && lessonLinesBySku(active).get(SKU)?.includes("Q: სატესტო კამერას ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება.") === true, JSON.stringify(active.map((l) => l.question)));
    // The prompt of a reply, built the way a reply builds it. The catalog describes only what is in
    // stock, so the fixture's camera is put on the shelf first (and its movement removed afterwards).
    await prisma.$transaction((tx) => setStockCount(tx, { productId: solar.id, newQty: 3, actor: "verify-bot-learning" }));
    const GENERAL_LINE = "Q: ინსტრუქცია მოყვება სატესტო კამერას?\nA: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.";
    const PRODUCT_LINE = "    Q: სატესტო კამერას ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება.";
    /** The catalog entry of the fixture's camera: its line, and what stands under it up to the next product or the paragraph after the list. */
    const cameraEntry = (prompt: string) => {
      const from = prompt.indexOf(`{sku: ${SKU}}`);
      return from < 0 ? "" : prompt.slice(from).split(/\n- |\n\n/)[0];
    };
    const promptWith = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
    check(
      "approved: the prompt a reply gets carries the whole-shop answer, before the catalog",
      promptWith.includes(GENERAL_LINE) && promptWith.indexOf(GENERAL_LINE) < promptWith.indexOf("Product catalog"),
      promptWith.slice(0, 200),
    );
    check(
      "...and the product's answer under that product's own line, with the paragraph that calls the facts the whole truth naming it",
      cameraEntry(promptWith).includes("\n  the owner's answers about it:\n") && cameraEntry(promptWith).includes(PRODUCT_LINE) && promptWith.includes("The facts and the owner's answers under each product are the whole truth about it"),
      cameraEntry(promptWith),
    );
    check(
      "...and both say the lessons add to what the bot knows and never override it (STALE-1 / SURF-4)",
      promptWith.includes("they add to the FAQs above, never override them: where one of them disagrees with an FAQ, the FAQ is current and wins") &&
        promptWith.includes("An answer adds to the facts and never overrides them: where it disagrees with the facts,"),
      promptWith.slice(promptWith.indexOf("Answers the owner gave"), promptWith.indexOf("Answers the owner gave") + 300),
    );
    await store.reviewLesson({ id: general.id, action: "retire", actor: "owner" });
    const afterRetire = await mine();
    check("retired: out of what the prompt reads", !afterRetire.some((l) => l.id === general.id) && afterRetire.some((l) => l.id === product.id));
    const promptAfterRetire = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
    check("...and out of the prompt, while the product's answer stays", !promptAfterRetire.includes(GENERAL_LINE) && cameraEntry(promptAfterRetire).includes(PRODUCT_LINE), cameraEntry(promptAfterRetire));
    const reopened = await store.reviewLesson({ id: general.id, action: "reopen", actor: "owner" });
    check("reopened: a waiting card again; rejecting twice is not an error", reopened.lesson.status === "pending" && (await store.reviewLesson({ id: general.id, action: "reject", actor: "owner" })).lesson.status === "rejected" && (await store.reviewLesson({ id: general.id, action: "reject", actor: "owner" })).lesson.status === "rejected");
    check(
      "a rejected card is out of what the prompt reads, and out of the prompt",
      !(await mine()).some((l) => l.id === general.id) && !(await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" })).includes(GENERAL_LINE),
    );
    const wrongMove = await store.reviewLesson({ id: general.id, action: "retire", actor: "owner" }).then(() => null, (err: unknown) => err);
    check("a move the status does not allow is refused", wrongMove instanceof store.LessonError && wrongMove.code === "bad_transition");

    console.log("7. a price in the text");
    const priced = await seed({ question: "სატესტო SIM ბარათი რა ჯდება?", answer: "მიახლოებით 1 კამერას 1 წელიწადში 30-50 ლარი უჯდება." });
    const refused = await store.reviewLesson({ id: priced.id, action: "approve", actor: "owner" }).then(() => null, (err: unknown) => err);
    check("approving „30-50 ლარი“ is refused", refused instanceof store.LessonError && refused.code === "lint" && refused.details.problems?.includes("price") === true && (await store.getLesson(priced.id))?.status === "pending", String(refused));
    const edited = await store.reviewLesson({ id: priced.id, action: "approve", actor: "owner", edit: { answer: "გააჩნია რომელ ბარათს ჩადებთ: ოპერატორის ტარიფზეა დამოკიდებული." } });
    check("and accepted after an edit, marked as edited", edited.lesson.status === "active" && edited.lesson.edited && edited.lesson.answer.startsWith("გააჩნია"));
    const badSku = await seed({});
    const noProduct = await store.reviewLesson({ id: badSku.id, action: "approve", actor: "owner", edit: { sku: `${tag}-no-such` } }).then(() => null, (err: unknown) => err);
    check("a product the catalog lacks is refused", noProduct instanceof store.LessonError && noProduct.code === "unknown_sku");

    console.log("9. replace");
    const old = await seed({ question: "სატესტო მიწოდებას რამდენი დღე სჭირდება?", answer: "მიწოდებას სამი დღე სჭირდება." });
    await store.reviewLesson({ id: old.id, action: "approve", actor: "owner" });
    const newer = await seed({ lane: "blocked", question: "სატესტო მიწოდება რამდენ ხანში ხდება?", answer: "მიწოდებას ორი დღე სჭირდება.", conflicts: [{ with: "lesson", ref: old.id, why: "two days against three" }] });
    const blocked = await store.reviewLesson({ id: newer.id, action: "approve", actor: "owner" }).then(() => null, (err: unknown) => err);
    check("a card that contradicts a live lesson is refused as it is", blocked instanceof store.LessonError && blocked.code === "conflicts" && (await store.getLesson(old.id))?.status === "active");
    const replaced = await store.reviewLesson({ id: newer.id, action: "approve", actor: "owner", replaceLessonIds: [old.id] });
    const oldNow = await store.getLesson(old.id);
    check("with replace: the new one is live and the old one retired together", replaced.lesson.status === "active" && oldNow?.status === "retired" && oldNow.decisionNote === `replaced by ${newer.id.slice(0, 8)}`, JSON.stringify([replaced.lesson.status, oldNow?.status, oldNow?.decisionNote]));
    const faqBlocked = await seed({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "other delivery days" }] });
    const stillBlocked = await store.reviewLesson({ id: faqBlocked.id, action: "approve", actor: "owner", replaceLessonIds: [old.id] }).then(() => null, (err: unknown) => err);
    check("a card that contradicts an FAQ cannot be approved without an override, whatever it replaces", stillBlocked instanceof store.LessonError && stillBlocked.code === "conflicts");

    console.log("10. two approvals at once");
    const twin = await seed({});
    const both = await Promise.all([
      store.reviewLesson({ id: twin.id, action: "approve", actor: "owner" }),
      store.reviewLesson({ id: twin.id, action: "approve", actor: "mcp" }),
    ]);
    const budgetAfter = await store.lessonBudget();
    check("both resolve, the lesson is active once", both.every((r) => r.lesson.status === "active") && both[0].budget.used === both[1].budget.used && budgetAfter.used === both[0].budget.used, JSON.stringify(both.map((r) => r.budget)));

    // Before "8": that scenario fills the budget, and an approval after it would be refused for room, not for a conflict.
    console.log("13. approving over a conflict (override)");
    // What a card that contradicts something carries, as the learner stores it.
    const FAQ_CONFLICT = [{ with: "faq", ref: "1", why: "other delivery days" }];
    const OWN_CONFLICT = [{ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "the prompt says a colleague will continue the conversation" }];
    const RULE_CONFLICT = [{ with: "rule", ref: "cash_on_delivery", why: "the owner offered a bank transfer" }];
    const refusalOf = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => err);
    const approveOver = (id: string, note?: string, actor = "owner") =>
      store.reviewLesson({ id, action: "approve", actor, override: true, ...(note !== undefined ? { note } : {}) });
    /** Still a waiting card, with nothing written to it: what a refusal must leave behind. */
    const untouched = async (id: string) => {
      const row = await store.getLesson(id);
      return row?.status === "pending" && row.decisionNote === null && row.decidedBy === null && row.decidedAt === null;
    };

    const overFaq = await seed({ lane: "blocked", conflicts: FAQ_CONFLICT });
    const faqNote = "I corrected FAQ 1 in Settings";
    const faqDone = await approveOver(overFaq.id, faqNote);
    check(
      "over an FAQ, on a note: active, and the note starts \"Approved over\" and says what it was over and why",
      faqDone.lesson.status === "active" &&
        faqDone.lesson.decisionNote?.startsWith("Approved over") === true &&
        faqDone.lesson.decisionNote === `Approved over FAQ 1: «${faqNote}»` &&
        faqDone.lesson.decidedBy === "owner",
      JSON.stringify([faqDone.lesson.status, faqDone.lesson.decisionNote, faqDone.lesson.decidedBy]),
    );
    check(
      "...stored as that, and what the bot's prompt reads",
      (await store.getLesson(overFaq.id))?.decisionNote === faqDone.lesson.decisionNote && (await store.listActiveLessonsForPrompt()).some((lesson) => lesson.id === overFaq.id),
    );

    const overOwn = await seed({ lane: "blocked", conflicts: OWN_CONFLICT });
    const ownPlain = await refusalOf(store.reviewLesson({ id: overOwn.id, action: "approve", actor: "owner", note: "I changed the prompt" }));
    check(
      "the owner's own instructions stand in the way of a plain approval, a note or not: refused, and nothing written",
      ownPlain instanceof store.LessonError && ownPlain.code === "conflicts" && (await untouched(overOwn.id)),
      String(ownPlain),
    );
    const ownDone = await approveOver(overOwn.id, "I changed the prompt");
    check(
      "over the owner's own instructions, on a note: active, and the note says so",
      ownDone.lesson.status === "active" && ownDone.lesson.decisionNote?.startsWith("Approved over") === true && ownDone.lesson.decisionNote === "Approved over owner instructions: «I changed the prompt»",
      JSON.stringify([ownDone.lesson.status, ownDone.lesson.decisionNote]),
    );

    const overRule = await seed({ lane: "blocked", conflicts: RULE_CONFLICT });
    const ruleTry = await refusalOf(approveOver(overRule.id, "I know what I am doing"));
    check(
      "over a rule of the bot's code: refused whatever the note, and nothing written",
      ruleTry instanceof store.LessonError && ruleTry.code === "conflicts" && (await untouched(overRule.id)),
      String(ruleTry),
    );
    const overBoth = await seed({ lane: "blocked", conflicts: [...OWN_CONFLICT, ...FAQ_CONFLICT, ...RULE_CONFLICT] });
    const bothTry = await refusalOf(approveOver(overBoth.id, "I changed all of it"));
    check(
      "...and the owner's instructions beside it do not help: refused, and only the rule of the code is named",
      bothTry instanceof store.LessonError &&
        bothTry.code === "conflicts" &&
        bothTry.details.conflicts?.length === 1 &&
        bothTry.details.conflicts?.[0]?.ref === "cash_on_delivery" &&
        (await untouched(overBoth.id)),
      String(bothTry),
    );
    const ruleRace = await Promise.allSettled([approveOver(overRule.id, "the owner knows best"), approveOver(overRule.id, "Claude knows best", "mcp")]);
    check(
      "...also when two ask at once: both refused cleanly, still nothing written",
      ruleRace.every((r) => r.status === "rejected" && r.reason instanceof store.LessonError && r.reason.code === "conflicts") && (await untouched(overRule.id)),
      JSON.stringify(ruleRace.map((r) => r.status)),
    );

    const shortCard = await seed({ lane: "blocked", conflicts: FAQ_CONFLICT });
    const shortTry = await refusalOf(approveOver(shortCard.id, "fix!"));
    const bareTry = await refusalOf(approveOver(shortCard.id));
    check(
      "a 4-character note is refused, and so is none: invalid_edit, and the card stays as it was",
      shortTry instanceof store.LessonError && shortTry.code === "invalid_edit" && bareTry instanceof store.LessonError && bareTry.code === "invalid_edit" && (await untouched(shortCard.id)),
      JSON.stringify([String(shortTry), String(bareTry)]),
    );
    const fiveChars = await approveOver(shortCard.id, "fixed");
    check("...five characters are enough", fiveChars.lesson.status === "active" && fiveChars.lesson.decisionNote === "Approved over FAQ 1: «fixed»", fiveChars.lesson.decisionNote ?? "");

    // A lesson in use is edited in place: no override, no note, and the record of how it got there stays.
    const reworded = "დიახ, ვიდეო ინსტრუქციაა ქართულ და ინგლისურ ენებზე.";
    const faqEdit = await store.reviewLesson({ id: overFaq.id, action: "approve", actor: "owner", edit: { answer: reworded } });
    check(
      "a lesson approved over an FAQ can be reworded afterwards: still active, marked edited, the record and its place in the prompt kept",
      faqEdit.lesson.status === "active" &&
        faqEdit.lesson.answer === reworded &&
        faqEdit.lesson.edited &&
        faqEdit.lesson.decisionNote === faqDone.lesson.decisionNote &&
        faqEdit.lesson.decidedAt?.getTime() === faqDone.lesson.decidedAt?.getTime(),
      JSON.stringify([faqEdit.lesson.status, faqEdit.lesson.answer, faqEdit.lesson.edited, faqEdit.lesson.decisionNote]),
    );
    const ownEdit = await store.reviewLesson({ id: overOwn.id, action: "approve", actor: "owner", edit: { answer: reworded } });
    check(
      "...and so can one approved over the owner's instructions",
      ownEdit.lesson.status === "active" && ownEdit.lesson.answer === reworded && ownEdit.lesson.decisionNote === ownDone.lesson.decisionNote,
      JSON.stringify([ownEdit.lesson.status, ownEdit.lesson.decisionNote]),
    );
    check("...and the bot reads the new wording", (await store.listActiveLessonsForPrompt()).find((lesson) => lesson.id === overFaq.id)?.answer === reworded);

    // The same card approved over its conflict twice at once, by the page and by Claude.
    const raceCard = await seed({ lane: "blocked", conflicts: FAQ_CONFLICT });
    const usedBefore = (await store.lessonBudget()).used;
    const twoOverrides = await Promise.allSettled([approveOver(raceCard.id, "the owner fixed FAQ 1", "owner"), approveOver(raceCard.id, "Claude fixed FAQ 1", "mcp")]);
    const raceRow = await store.getLesson(raceCard.id);
    const usedAfter = (await store.lessonBudget()).used;
    const activeCopies = await prisma.botLesson.count({ where: { conversationId: `${tag}:seed`, question: raceCard.question, status: "active" } });
    check(
      "two override approvals at once: one wins and the other is a no-op or a clean refusal, never an error",
      twoOverrides.some((r) => r.status === "fulfilled") && twoOverrides.every((r) => r.status === "fulfilled" || r.reason instanceof store.LessonError),
      JSON.stringify(twoOverrides.map((r) => (r.status === "fulfilled" ? r.value.lesson.status : String(r.reason)))),
    );
    check(
      "...one active lesson, with the winner's actor and note and not a mixture, counted once in the budget",
      raceRow?.status === "active" &&
        activeCopies === 1 &&
        usedAfter - usedBefore === lessonChars(raceCard) &&
        ((raceRow.decidedBy === "owner" && raceRow.decisionNote === "Approved over FAQ 1: «the owner fixed FAQ 1»") ||
          (raceRow.decidedBy === "mcp" && raceRow.decisionNote === "Approved over FAQ 1: «Claude fixed FAQ 1»")),
      JSON.stringify([raceRow?.status, raceRow?.decidedBy, raceRow?.decisionNote, activeCopies, usedAfter - usedBefore]),
    );
    check("...and each caller was told what the database holds", twoOverrides.every((r) => r.status !== "fulfilled" || r.value.lesson.decisionNote === raceRow?.decisionNote));

    console.log("14. what the review of 7 Nov found, in real SQL");
    // MUT-14 (V2): the daily cap is a 24 hour window. A scan from 30 hours ago, backdated by SQL because updatedAt is
    // Prisma's to set, is not in today's spend and is in a longer one.
    const spentBefore = await store.spentSince(ago(24 * 60 * MIN));
    const oldSpend = await prisma.botLessonScan.create({ data: { turnKey: `${tag}-old-spend`, conversationId: `${tag}:spend`, ownerMessageIds: [], turnAt: ago(31 * 60 * MIN), outcome: "ignored", costUsd: 5 } });
    conversationIds.push(`${tag}:spend`);
    await prisma.$executeRaw`UPDATE bot_lesson_scan SET "updatedAt" = ${ago(30 * 60 * MIN)} WHERE id = ${oldSpend.id}`;
    const spentAfter = await store.spentSince(ago(24 * 60 * MIN));
    const spentLonger = await store.spentSince(ago(40 * 60 * MIN));
    check(
      "what was spent more than 24 hours ago is not in today's cap, and is in a longer window",
      Math.abs(spentAfter - spentBefore) < 1e-9 && spentLonger - spentBefore >= 5 - 1e-9,
      JSON.stringify({ spentBefore, spentAfter, spentLonger }),
    );

    // MUT-14 (V5): the owner's veto sticks. A card he rejected is compared with, so the same answer is counted on it and
    // never offered again, with automatic lessons on and a second check that passes.
    const vetoAnswer = "ბატარეა მზის პანელზე იმუხტება და ღამითაც უპრობლემოდ მუშაობს ზამთარშიც.";
    const vetoQuestion = "ბატარეა მზის პანელზე იმუხტება?";
    const rejectedCard = await seed({ question: vetoQuestion, answer: vetoAnswer, sku: SKU });
    await store.reviewLesson({ id: rejectedCard.id, action: "reject", actor: "owner" });
    const veto = await ownerChat("veto", ["ბატარეა მზის პანელზე იმუხტება და ღამითაც უპრობლემოდ მუშაობს ზამთარშიც"]);
    const vetoRun = await learn([veto.conversationId], {
      autoApply: true,
      extractImpl: model(() => ({ lessons: [{ question: vetoQuestion, answer: vetoAnswer }] })),
      generaliseImpl: async () => ({ data: CLEAN, model: "fake-model", costUsd: 0 }),
    });
    const vetoRow = await store.getLesson(rejectedCard.id);
    check(
      "a card he rejected is not offered again, even with automatic lessons on: counted on it, nothing made, nothing live",
      vetoRun.lessons === 0 && vetoRun.repeats === 1 && vetoRun.activated === 0 && vetoRow?.status === "rejected" && vetoRow.seenCount === 2 && (await lessonsOf(veto.conversationId)).length === 0,
      JSON.stringify([vetoRun.lessons, vetoRun.repeats, vetoRun.activated, vetoRow?.status, vetoRow?.seenCount]),
    );

    // SURF-1: two contradicting lessons. The second card goes live while the first waits; the first then carries the conflict too.
    const olderCard = await seed({ lane: "needs_ok", question: "სატესტო მიწოდება რამდენ დღეში ხდება ჩვენთან?", answer: "მიწოდებას ერთი ან ორი დღე სჭირდება." });
    const newerCard = await seed({ lane: "blocked", question: "სატესტო მიწოდებას რამდენი დღე სჭირდება?", answer: "მიწოდებას ორი ან სამი დღე სჭირდება.", conflicts: [{ with: "lesson", ref: olderCard.id, why: "1-2 days against 2-3 days" }] });
    await store.reviewLesson({ id: newerCard.id, action: "approve", actor: "owner" });
    const firstNow = await store.getLesson(olderCard.id);
    const plainFirst = await store.reviewLesson({ id: olderCard.id, action: "approve", actor: "owner" }).then(() => null, (err: unknown) => err);
    check(
      "a card that goes live next to a waiting one it contradicts marks that one too: its plain approval is refused",
      firstNow?.conflicts.some((c) => c.with === "lesson" && c.ref === newerCard.id) === true && plainFirst instanceof store.LessonError && plainFirst.code === "conflicts" && (await store.getLesson(olderCard.id))?.status === "pending",
      JSON.stringify([firstNow?.conflicts, String(plainFirst)]),
    );
    const swapFirst = await store.reviewLesson({ id: olderCard.id, action: "approve", actor: "owner", replaceLessonIds: [newerCard.id] });
    check("...and replacing the other lesson goes through, one live", swapFirst.lesson.status === "active" && (await store.getLesson(newerCard.id))?.status === "retired");

    console.log("15. what the second review found, in real SQL");
    // R2-LEARN-5: one reply of the model with two answers that say the opposite. Neither card has an id when decide() runs, so
    // the store writes each with a pointer to the other, in the very write that creates it.
    const IN = "ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";
    const OUT = "ბარათი კამერაში სლოტში არ ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";
    const oppositePair = await ownerChat("pair", ["ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად და არ ჩაიდება გარეთ"]);
    await learn([oppositePair.conversationId], { extractImpl: model(() => ({ lessons: [{ question: "ბარათი სად ჩაიდება?", answer: IN, sku: null }, { question: "ბარათი სად ჩაიდება?", answer: OUT, sku: null }] })) });
    const pairCards = await lessonsOf(oppositePair.conversationId);
    const pointsAt = (row: (typeof pairCards)[number] | undefined, other: (typeof pairCards)[number] | undefined) =>
      ((row?.conflicts ?? []) as { with?: string; ref?: string }[]).some((c) => c.with === "lesson" && c.ref === other?.id);
    check(
      "two opposed answers of one sitting are two waiting cards that point at each other (ids the store chose, written with the cards)",
      pairCards.length === 2 && pairCards.every((c) => c.status === "pending" && c.lane === "needs_ok") && pointsAt(pairCards[0], pairCards[1]) && pointsAt(pairCards[1], pairCards[0]),
      JSON.stringify(pairCards.map((c) => [c.id, c.lane, c.conflicts])),
    );
    await store.reviewLesson({ id: pairCards[0]!.id, action: "approve", actor: "owner" });
    const secondPlain = await store.reviewLesson({ id: pairCards[1]!.id, action: "approve", actor: "owner" }).then(() => null, (err: unknown) => err);
    check(
      "...the first approval goes through and the second is then refused: it reverses a lesson the bot uses",
      secondPlain instanceof store.LessonError && secondPlain.code === "conflicts" && (await store.getLesson(pairCards[1]!.id))?.status === "pending",
      String(secondPlain),
    );
    const secondSwap = await store.reviewLesson({ id: pairCards[1]!.id, action: "approve", actor: "owner", replaceLessonIds: [pairCards[0]!.id] });
    check("...and replacing the first lets it through, one live", secondSwap.lesson.status === "active" && (await store.getLesson(pairCards[0]!.id))?.status === "retired");

    // R2-LEARN-5: a waiting card nobody said anything against when it was made, reworded into the reverse of a live lesson.
    const liveBox = await seed({ lane: "needs_ok", question: "სატესტო ბარათის ჩადება როგორ ხდება?", answer: IN });
    await store.reviewLesson({ id: liveBox.id, action: "approve", actor: "owner" });
    const waitingBox = await seed({ lane: "needs_ok", question: "სატესტო ბარათი სად იდება?", answer: "ბარათი ჩაიდება კამერაში." });
    const reversed = await store.reviewLesson({ id: waitingBox.id, action: "approve", actor: "owner", edit: { answer: OUT } }).then(() => null, (err: unknown) => err);
    check(
      "a waiting card reworded into the reverse of a live lesson is refused at approval, and stays a waiting card",
      reversed instanceof store.LessonError && reversed.code === "conflicts" && reversed.details.conflicts?.some((c) => c.ref === liveBox.id) === true && (await store.getLesson(waitingBox.id))?.status === "pending",
      String(reversed),
    );
    const reversedSwap = await store.reviewLesson({ id: waitingBox.id, action: "approve", actor: "owner", edit: { answer: OUT }, replaceLessonIds: [liveBox.id] });
    check("...and goes live as a replacement of it", reversedSwap.lesson.status === "active" && (await store.getLesson(liveBox.id))?.status === "retired");

    // R2-LEARN-7: an owner reply older than three days is never made live by itself, however clean the card and the second check.
    const oldReply = await ownerChat("old-reply", ["ლინზა მტვერსაც უძლებს და წვიმაშიც მკაფიო გამოსახულებას იძლევა"], 4 * 24 * 60);
    let secondChecks = 0;
    const oldRun = await learn([oldReply.conversationId], {
      autoApply: true,
      extractImpl: model(() => ({ lessons: [{ question: "ლინზა წვიმაში მუშაობს?", answer: "ლინზა მტვერსაც უძლებს და წვიმაშიც მკაფიო გამოსახულებას იძლევა." }] })),
      generaliseImpl: async () => (secondChecks++, { data: CLEAN, model: "fake-model", costUsd: 0 }),
    });
    const oldCard = (await lessonsOf(oldReply.conversationId))[0];
    check(
      "a card from an owner reply older than 3 days stays a waiting card in the ready lane, with the note, and is not sent to the second check",
      oldRun.lessons === 1 && oldRun.activated === 0 && secondChecks === 0 && oldCard?.status === "pending" && oldCard.lane === "ready" && oldCard.decisionNote === "Not applied automatically: older than 3 days: check it",
      JSON.stringify([oldRun.lessons, oldRun.activated, secondChecks, oldCard?.status, oldCard?.lane, oldCard?.decisionNote]),
    );

    // STALE-1: approved over an FAQ and over a product's facts, the card records what they say now, found by the FAQ's question.
    const FAQ_TEXT = "მიწოდება ორ სამუშაო დღეში ხდება.";
    const FACTS_TEXT = "Outdoor camera. The memory card is sold separately.";
    faqsTouched = true;
    await prisma.appSetting.upsert({
      where: { key: "bot_faqs" },
      create: { key: "bot_faqs", value: [{ q: "მისამართი", a: "ონლაინ მაღაზია ვართ." }, { q: "მიწოდება", a: FAQ_TEXT }] },
      update: { value: [{ q: "მისამართი", a: "ონლაინ მაღაზია ვართ." }, { q: "მიწოდება", a: FAQ_TEXT }] },
    });
    await prisma.product.update({ where: { sku: SKU }, data: { description: ` ${FACTS_TEXT}\n` } });
    const overFaqAndFacts = await seed({
      lane: "blocked",
      sku: SKU,
      question: "სატესტო ბარათი მოყვება კამერას?",
      answer: "ბარათი ცალკე იყიდება და კამერასთან ერთად არ მოდის.",
      conflicts: [
        { with: "faq", ref: "9", why: "other days", faqQuestion: "მიწოდება", seen: "00000001" },
        { with: "product", ref: SKU, why: "the card is included", seen: "00000002" },
      ],
    });
    await store.reviewLesson({ id: overFaqAndFacts.id, action: "approve", actor: "owner", override: true, note: "I fixed the FAQ and the facts" });
    const recorded = (await store.getLesson(overFaqAndFacts.id))?.conflicts ?? [];
    check(
      "approved over an FAQ and a product's facts, the card records what each says now (the FAQ found by its question, not its place)",
      recorded[0]?.seen === sourceFingerprint(FAQ_TEXT) && recorded[0]?.faqQuestion === "მიწოდება" && recorded[1]?.seen === sourceFingerprint(FACTS_TEXT),
      JSON.stringify(recorded),
    );
    await restoreFaqs();

    // SURF-5: what the card showed is what the approval is judged against. Approved meanwhile with another wording, the stale
    // tab's save is refused and the newer wording stays; a second identical approval is no change.
    const shownCard = await seed({ lane: "needs_ok", question: "სატესტო გარანტია რამდენ ხანს გრძელდება?", answer: "გარანტია ერთ წელს გრძელდება." });
    const shown = { status: "pending" as const, question: shownCard.question, answer: shownCard.answer, sku: null };
    const firstApproval = await store.reviewLesson({ id: shownCard.id, action: "approve", actor: "mcp", edit: { answer: "გარანტია ერთი წლის განმავლობაში გრძელდება." }, expect: shown });
    const staleSave = await store.reviewLesson({ id: shownCard.id, action: "approve", actor: "owner", edit: { answer: "გარანტია ერთ წელს გრძელდება, აქსესუარების გარდა." }, expect: shown }).then(() => null, (err: unknown) => err);
    const sameAgain = await store.reviewLesson({ id: shownCard.id, action: "approve", actor: "mcp", expect: shown });
    check(
      "a stale tab's save is refused and the wording approved meanwhile stays; asking again for what is live changes nothing",
      firstApproval.changed && staleSave instanceof store.LessonError && staleSave.code === "bad_transition" && (await store.getLesson(shownCard.id))?.answer === "გარანტია ერთი წლის განმავლობაში გრძელდება." && sameAgain.changed === false,
      JSON.stringify([firstApproval.changed, String(staleSave), sameAgain.changed]),
    );

    // ENUM-1 (4): a sitting that failed three times under an older prompt is examined again; one that failed under this prompt is not.
    const failedOld = await ownerChat("failed-old", ["ბატარეა დამტენზე უპრობლემოდ იმუხტება და ღამითაც მუშაობს მშვიდად"]);
    const failedNow = await ownerChat("failed-now", ["სიგნალს კარგად იჭერს კამერა და ტელეფონში სწრაფად ჩანს უპრობლემოდ"]);
    for (const [chatRow, version] of [[failedOld, PROMPT_VERSION - 1], [failedNow, PROMPT_VERSION]] as const) {
      await prisma.botLessonScan.create({
        data: { turnKey: chatRow.owner[0]!, conversationId: chatRow.conversationId, ownerMessageIds: chatRow.owner, turnAt: ago(60 * MIN), outcome: "error", attempts: 3, errorMessage: "lessons: touches.0: invalid option", promptVersion: version },
      });
    }
    const reopenedRun = await learn([failedOld.conversationId], { extractImpl: model(() => ({ lessons: [] })) });
    const stillSettled = await learn([failedNow.conversationId], { extractImpl: model(() => ({ lessons: [] })) });
    check(
      "three failures under an older prompt are tried again; under this prompt they stay settled",
      reopenedRun.candidates === 1 && reopenedRun.examined === 1 && stillSettled.candidates === 0 && stillSettled.examined === 0,
      JSON.stringify([reopenedRun.candidates, reopenedRun.examined, stillSettled.candidates, stillSettled.examined]),
    );

    // ...and the database's own "already examined" query reads the same rule: a failure with its tries used up under an older
    // prompt covers no other sitting, so one that shares its owner message is saved.
    const overlapOld = await ownerChat("failed-overlap", ["კამერა ბარათზე წერს და ტელეფონიდან ჩანაწერს უპრობლემოდ ნახავთ"]);
    await prisma.botLessonScan.create({
      data: { turnKey: overlapOld.owner[0]!, conversationId: overlapOld.conversationId, ownerMessageIds: overlapOld.owner, turnAt: ago(60 * MIN), outcome: "error", attempts: 3, errorMessage: "lessons: touches.0: invalid option", promptVersion: PROMPT_VERSION - 1 },
    });
    const overlapSave = await store.saveScan({ turnKey: `${tag}-overlap-other`, conversationId: overlapOld.conversationId, ownerMessageIds: [overlapOld.owner[0]!], turnAt: ago(60 * MIN), outcome: "ignored", items: [], creates: [], repeats: [], model: null, costUsd: null, promptVersion: PROMPT_VERSION });
    check("...and so does the database's own 'already examined' query: such a failure covers no other sitting", overlapSave.saved === true, JSON.stringify(overlapSave));

    console.log("8. the budget");
    const filler = "ა".repeat(270);
    const big = [];
    // Twelve of ~330 characters: more than the budget holds, whatever is active already.
    for (let i = 0; i < 12; i++) big.push(await seed({ question: `სატესტო დიდი გაკვეთილი ნომერი ${i} რას ამბობს ზუსტად?`, answer: `${filler} დიახ.` }));
    let refusedAt = -1;
    let overBudget: unknown = null;
    for (const [i, lesson] of big.entries()) {
      try {
        await store.reviewLesson({ id: lesson.id, action: "approve", actor: "owner" });
      } catch (err) {
        refusedAt = i;
        overBudget = err;
        break;
      }
    }
    const used = (await store.lessonBudget()).used;
    const refusedLesson = refusedAt >= 0 ? big[refusedAt] : undefined;
    check("the approval that would pass 3,000 characters is refused, and stays a waiting card", overBudget instanceof store.LessonError && overBudget.code === "over_budget" && used <= MAX_ACTIVE_LESSON_CHARS && refusedLesson !== undefined && (await store.getLesson(refusedLesson.id))?.status === "pending", `refused at ${refusedAt}, used ${used}`);
    // Two more at once into room for none: both refused, nothing slips past the lock.
    const pair = refusedAt >= 0 ? big.slice(refusedAt, refusedAt + 2) : [];
    const race = await Promise.allSettled(pair.map((lesson) => store.reviewLesson({ id: lesson.id, action: "approve", actor: "owner" })));
    check("two at once into a full budget: neither gets in", pair.length === 2 && race.every((r) => r.status === "rejected") && (await store.lessonBudget()).used === used, JSON.stringify(race.map((r) => r.status)));
    // A ready card cannot go live into a full budget either. As long as the ones that did not fit.
    const sound = `ხმასაც იწერს ${filler.slice(0, 260)}`;
    const fullChat = await ownerChat("full", [sound]);
    await learn([fullChat.conversationId], {
      autoApply: true,
      extractImpl: model(() => ({ lessons: [{ question: "სატესტო კამერა ხმასაც იწერს თუ მხოლოდ გამოსახულებას აჩვენებს ტელეფონში?", answer: sound }] })),
      generaliseImpl: async () => ({ data: CLEAN, model: "fake-model", costUsd: 0 }),
    });
    const fullLesson = (await lessonsOf(fullChat.conversationId))[0];
    check("automatic into a full budget: the card waits, and says why", fullLesson?.status === "pending" && fullLesson.lane === "ready" && fullLesson.decisionNote === "Not applied automatically: over_budget" && (await store.lessonBudget()).used === used, JSON.stringify([fullLesson?.status, fullLesson?.lane, fullLesson?.risks, fullLesson?.decisionNote]));
    console.log("12. a lessons read that fails");
    {
      // The read made the way buildSystemPrompt makes it, failing the way a server whose migration has
      // not reached it would: the table is not there. Stubbed on the client, as src/lib/bot/context.test.ts does.
      const delegate = prisma.botLesson as unknown as { findMany: unknown };
      const realFindMany = delegate.findMany;
      const realError = console.error;
      const logged: string[] = [];
      let broken = "";
      let thrown: unknown = null;
      delegate.findMany = async () => {
        throw new Error('relation "bot_lesson" does not exist');
      };
      console.error = (...args: unknown[]) => void logged.push(args.join(" "));
      try {
        broken = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
      } catch (err) {
        thrown = err;
      } finally {
        delegate.findMany = realFindMany;
        console.error = realError;
      }
      check("a lessons read that throws still yields a prompt", thrown === null && broken.includes("Product catalog") && broken.includes("SELLING:"), String(thrown));
      check(
        "...with no lesson in it, and the failure logged at most once",
        !broken.includes("ხრახნებიც მოყვება") && !broken.includes("Answers the owner gave customers himself.") && logged.length <= 1,
        JSON.stringify(logged),
      );
      const healed = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
      check("the next prompt has the lessons again once the read works", healed.includes("ხრახნებიც მოყვება"));
      process.env.BOT_LESSONS = "0";
      const switchedOff = await buildSystemPrompt("verify-page-1", { sales: true, replyLanguage: "ka" });
      delete process.env.BOT_LESSONS;
      check("BOT_LESSONS=0 takes every lesson out of the prompt without touching a row", !switchedOff.includes("ხრახნებიც მოყვება") && !switchedOff.includes("Answers the owner gave customers himself."));
    }

    console.log("the cards waiting, and what was not learned");
    const counts = await store.pendingLessonCounts();
    // The cards waiting, read another way: the lanes add up to the total for ANY status, so that identity could not catch a
    // count that had lost its status filter (every card ever made, and the age of the oldest one ever).
    const waitingCards = await store.listLessons({ status: "pending" });
    check(
      "pendingLessonCounts counts exactly the waiting cards, and the age of the oldest of them",
      waitingCards.length > 0 &&
        counts.total === waitingCards.length &&
        counts.total === counts.ready + counts.needsOk + counts.blocked &&
        counts.oldestCreatedAt?.getTime() === Math.min(...waitingCards.map((l) => l.createdAt.getTime())),
      JSON.stringify(counts),
    );
    const { loadAttentionWithoutRestock } = await import("../src/lib/dashboard/attention");
    const todo = await loadAttentionWithoutRestock().catch((err: unknown) => String(err));
    const lessonsRow = typeof todo === "string" ? undefined : todo.find((item) => item.kind === "bot_lessons");
    check(
      "Home's To-do lists the waiting cards (the loader the Home page really uses)",
      typeof todo !== "string" && lessonsRow?.count === waitingCards.length,
      typeof todo === "string" ? todo : JSON.stringify(lessonsRow),
    );
    const recent = await store.recentScanItems(200);
    check("recentScanItems lists why lines were not learned, and the sitting that failed", recent.some((item) => item.reason === "no_owner_evidence") && recent.some((item) => item.reason === "error" && item.conversationId === flaky.conversationId), JSON.stringify(recent.slice(0, 3)));
    const lanes = waitingCards.map((l) => ({ ready: 0, needs_ok: 1, blocked: 2 })[l.lane] ?? 9);
    check("listLessons puts waiting cards in lane order", waitingCards.length > 0 && lanes.every((lane, i) => i === 0 || lanes[i - 1] <= lane), JSON.stringify(lanes));

    console.log("the two switches");
    await prisma.appSetting.deleteMany({ where: { key: BOT_LEARNING_KEY } });
    const off = await readBotLearningToggle();
    check("no row: learning off, automatic off", !off.enabled && !off.autoApply);
    await saveBotLearningToggle({ enabled: true }, "verify");
    const on = await saveBotLearningToggle({ autoApply: true }, "verify");
    check("each switch saved alone, both kept", on.enabled && on.autoApply && on.changedBy === "verify");
  } finally {
    await prisma.appSetting.deleteMany({ where: { key: BOT_LEARNING_KEY } });
    if (keepToggle) await prisma.appSetting.create({ data: { key: BOT_LEARNING_KEY, value: keepToggle.value as never } });
    if (faqsTouched) await restoreFaqs();
    await prisma.botLesson.deleteMany({ where: { conversationId: { in: conversationIds } } });
    await prisma.botLessonScan.deleteMany({ where: { conversationId: { in: conversationIds } } });
    await prisma.writeActionLog.deleteMany({ where: { actionType: "send_message_recipient", targetId: { startsWith: `${tag}:` } } });
    await prisma.message.deleteMany({ where: { conversationId: { in: conversationIds } } });
    await prisma.conversation.deleteMany({ where: { conversationId: { in: conversationIds } } });
    await prisma.stockMovement.deleteMany({ where: { productId: solar.id } });
    await prisma.product.deleteMany({ where: { sku: SKU } });
    if (syncRunIds.length > 0) await prisma.syncRun.deleteMany({ where: { id: { in: syncRunIds } } });
    await prisma.$disconnect();
  }
  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
