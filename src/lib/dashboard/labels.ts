import type { PeriodKey } from "./period";
import type { ExclusionReason, OrderOutcome } from "./outcome";
import type { RestockStatus } from "@/lib/purchasing/restockPlan";

/**
 * Every word the Home dashboard shows, in Georgian (the owner's language; the rest of the
 * app stays English). One dictionary, so a wording change is one edit and no section can
 * drift into English. No server imports: client components import this module directly.
 * Interpolated strings are functions — never pass them as props to a client component
 * (functions don't serialize); call them on whichever side renders the text.
 *
 * Grammar notes for whoever edits this file:
 * - Nouns stay singular after a numeral: "5 შეკვეთა", "3 დღე", "2 ამანათი".
 * - Postpositions attach to digits with a hyphen: "24 ოქტ-დან", "12%-ით", "15 წთ-ის წინ".
 * - "დღე" takes the genitive "დღის" ("2 დღის წინ"), so age phrases are built per unit
 *   below rather than by gluing "-ის" onto a formatted number.
 */

export const HOME_SECTION_IDS = ["summary", "todo", "sales", "profit", "delivery", "cameras", "ads", "chats", "bot"] as const;
export type HomeSectionId = (typeof HOME_SECTION_IDS)[number];

/** Short month names, January first. Hardcoded on purpose: ICU's "ka" data differs between machines. */
export const KA_MONTHS_SHORT = ["იან", "თებ", "მარ", "აპრ", "მაი", "ივნ", "ივლ", "აგვ", "სექ", "ოქტ", "ნოე", "დეკ"] as const;
export const KA_MONTHS_LONG = [
  "იანვარი",
  "თებერვალი",
  "მარტი",
  "აპრილი",
  "მაისი",
  "ივნისი",
  "ივლისი",
  "აგვისტო",
  "სექტემბერი",
  "ოქტომბერი",
  "ნოემბერი",
  "დეკემბერი",
] as const;

/** To-do item kinds, most severe first (the order the card sorts groups in when severity ties). */
export const TODO_KINDS = [
  "westore_attention",
  "customer_change_request",
  "customer_cancel_request",
  "status_conflict",
  "send_unknown",
  "returning",
  "oversold",
  "restock",
  "not_sent",
  "missing_details",
  "delivered_pending",
  "stale",
  "stock_mismatch",
  "chat_issues",
  "lost_open",
  "unit_cost_missing",
  "fx_missing",
  "bot_failures",
  "bot_lessons",
  "suggested_link",
  "unlinked",
  "unknown_status",
  "fx_stale",
  "bot_blocked",
  "unread_chats",
] as const;
export type TodoKind = (typeof TODO_KINDS)[number];
export type TodoSeverity = "critical" | "warning" | "info";

export const PNL_LINE_KEYS = ["revenue", "goods", "delivery", "cod_fee", "storage", "ads", "profit"] as const;
export type PnlLineKey = (typeof PNL_LINE_KEYS)[number];
/** How sure a money figure is; shown as a tag next to every P&L line. */
export type CostBasis = "actual" | "estimate" | "missing" | "not_tracked";
/** Which rule produced a unit cost (M6: manual cost sits between received POs and the latest batch). */
export type UnitCostRule = "received_avg" | "manual" | "latest_batch" | "none";

/**
 * Pipeline stages by NAME. The Westore status id -> stage map lives in
 * lib/westore/core/statusMap.ts (one map, owned by the Westore side); no status ids here.
 */
export const DASH_STAGES = [
  "needs_details",
  "not_sent",
  "sending",
  "unknown",
  "registered",
  "in_delivery",
  "delivered",
  "returning",
  "returned",
  "cancelled",
  "other",
] as const;
export type DashStage = (typeof DASH_STAGES)[number];

export const BOT_COVERAGE_KEYS = [
  "sent",
  "sent_fallback",
  "failed",
  "owner_answered",
  "blocked_by_meta",
  "abandoned",
  "stuck",
  "pending",
  "none",
] as const;
export type BotCoverageKey = (typeof BOT_COVERAGE_KEYS)[number];

const nav = {
  summary: "შეჯამება",
  todo: "გასაკეთებელი",
  sales: "გაყიდვები",
  profit: "მოგება",
  delivery: "მიწოდება",
  cameras: "კამერები",
  ads: "რეკლამა",
  chats: "ჩატები",
  bot: "ბოტი",
} satisfies Record<HomeSectionId, string>;

const periods = {
  today: "დღეს",
  "7d": "7 დღე",
  "30d": "30 დღე",
  "90d": "90 დღე",
  mtd: "ეს თვე",
} satisfies Record<PeriodKey, string>;

/** The period as the subject of a sentence: "ბოლო 30 დღე: 6 შეკვეთა". */
const periodCaption = {
  today: "დღეს",
  "7d": "ბოლო 7 დღე",
  "30d": "ბოლო 30 დღე",
  "90d": "ბოლო 90 დღე",
  mtd: "ეს თვე",
} satisfies Record<PeriodKey, string>;

/** What a delta compares against — "today" is yesterday up to the same hour (like with like). */
const vs = {
  today: "გუშინდელთან შედარებით, იმავე საათამდე",
  "7d": "წინა 7 დღესთან შედარებით",
  "30d": "წინა 30 დღესთან შედარებით",
  "90d": "წინა 90 დღესთან შედარებით",
  mtd: "წინა თვის იმავე დღეებთან შედარებით",
} satisfies Record<PeriodKey, string>;

const todoKinds = {
  westore_attention: { title: "Westore: საჭიროა თქვენი გადაწყვეტილება", hint: "გახსენით შეკვეთა და ნახეთ, რა მოხდა." },
  customer_change_request: {
    title: "კლიენტს უკვე გაგზავნილი შეკვეთის შეცვლა სურს",
    hint: "ბოტმა უთხრა, რომ დაუკავშირდებით.",
  },
  customer_cancel_request: {
    title: "კლიენტს უკვე გაგზავნილი შეკვეთის გაუქმება სურს",
    hint: "გააუქმეთ Westore-ის კაბინეტში და დაუკავშირდით კლიენტს.",
  },
  status_conflict: { title: "Westore-ის და აქაური სტატუსები არ ემთხვევა", hint: "შეამოწმეთ შეკვეთა ორივე მხარეს." },
  send_unknown: {
    title: "გაგზავნა დაუდასტურებელია",
    hint: "შეამოწმეთ Westore-ის კაბინეტში, შეიქმნა თუ არა შეკვეთა.",
  },
  returning: { title: "ამანათი უკან ბრუნდება", hint: "გააუქმეთ შეკვეთა — მარაგი დაბრუნდება." },
  oversold: { title: "გაყიდულია მარაგზე მეტი", hint: "მარაგი მინუსშია — შეამოწმეთ რაოდენობა." },
  restock: { title: "მარაგის შევსების დროა", hint: "ნახეთ შესყიდვების გეგმა." },
  not_sent: { title: "Westore-ში გასაგზავნი შეკვეთები", hint: "გახსენით შეკვეთა და გააგზავნეთ Westore-ში." },
  missing_details: {
    title: "შეკვეთას აკლია სახელი, ტელეფონი ან მისამართი",
    hint: "შეავსეთ, სანამ Westore-ში გაგზავნით.",
  },
  delivered_pending: {
    title: "Westore-მა ჩააბარა, აქ ჯერ მოლოდინშია",
    hint: "დაადასტურეთ თანხა და მონიშნეთ მიწოდებულად.",
  },
  stale: { title: "ამანათის სტატუსი დიდი ხანია არ შეცვლილა", hint: "გადაამოწმეთ Westore-ის კაბინეტში." },
  stock_mismatch: { title: "მარაგი არ ემთხვევა Westore-ს", hint: "შეადარეთ აქაური რაოდენობა Westore-ის საწყობს." },
  chat_issues: {
    title: "ჩატები პრობლემით",
    hint: "ბოლო 7 დღეში კლიენტი პრობლემას უჩიოდა — გახსენით ჩატები.",
  },
  lost_open: { title: "დაკარგული გაყიდვები", hint: "კლიენტს სურდა ყიდვა, მაგრამ შეკვეთა ვერ შედგა." },
  unit_cost_missing: {
    title: "თვითღირებულება შეუყვანელია",
    hint: "შეიყვანეთ პარამეტრებში — მის გარეშე მოგება ვერ ითვლება.",
  },
  fx_missing: { title: "დოლარის კურსი აკლია", hint: "მიუთითეთ კურსი პარამეტრებში." },
  bot_failures: { title: "ბოტმა ვერ უპასუხა", hint: "ბოლო 24 საათში ზოგ შეტყობინებას პასუხი არ გაეგზავნა." },
  bot_lessons: {
    title: "ბოტის გაკვეთილები დასამტკიცებელია",
    hint: "ბოტმა თქვენი პასუხებიდან ისწავლა — გადახედეთ და დაამტკიცეთ ან უარყავით.",
  },
  suggested_link: {
    title: "Westore-ში ხელით შექმნილი შეკვეთა — დავაკავშიროთ?",
    hint: "ტელეფონი და თანხა ემთხვევა აქაურ შეკვეთას.",
  },
  unlinked: { title: "Westore-ის შეკვეთა არაფერზეა მიბმული", hint: "მიაბით აქაურ შეკვეთას Westore-ის პარამეტრებში." },
  unknown_status: { title: "Westore-ის უცნობი სტატუსი", hint: "Westore-მა სტატუსების სია შეიძლება შეცვალა." },
  fx_stale: { title: "დოლარის კურსი მოძველებულია", hint: "ეროვნული ბანკის კურსი რამდენიმე დღეა არ განახლებულა." },
  bot_blocked: { title: "Meta ზღუდავს ბოტის პასუხებს", hint: "ამას აქედან ვერ გამოასწორებთ; ჩანს ინფორმაციისთვის." },
  unread_chats: { title: "წაუკითხავი ჩატები", hint: "გახსენით ჩატები." },
} satisfies Record<TodoKind, { title: string; hint: string }>;

/**
 * WestoreShipment.attention codes (lib/westore/core/statusMap.ts, lib/westore/guard.ts and the
 * migration's backfill), as the reason line under a To-do item. Unknown codes fall back to
 * the generic westore_attention title via attentionLabel().
 */
const westoreAttention: Record<string, string> = {
  status_conflict: "Westore ჯერ კიდევ აწვდის შეკვეთას, რომელიც აქ დახურულია",
  westore_delivered_tnlu_closed: "Westore-მა ჩააბარა და თანხა აიღო შეკვეთაზე, რომელიც აქ გაუქმებულია",
  returned_after_delivered: "Westore აბრუნებს შეკვეთას, რომელიც აქ მიწოდებულად ითვლება",
  customer_change_request: "კლიენტს უკვე გაგზავნილი შეკვეთის შეცვლა სურს",
  customer_cancel_request: "კლიენტს უკვე გაგზავნილი შეკვეთის გაუქმება სურს",
  needs_owner: "საჭიროა თქვენი შემოწმება",
};

const severity = {
  critical: "სასწრაფო",
  warning: "ყურადღება",
  info: "ინფორმაცია",
} satisfies Record<TodoSeverity, string>;

const pnlLines = {
  revenue: "შემოსავალი",
  goods: "საქონლის თვითღირებულება",
  delivery: "მიწოდება",
  cod_fee: "Westore-ის საკომისიო",
  storage: "შენახვა და შეფუთვა",
  ads: "რეკლამა",
  profit: "მოგება (დაახლ.)",
} satisfies Record<PnlLineKey, string>;

const tags = {
  actual: "ფაქტობრივი",
  estimate: "შეფასება",
  missing: "აკლია",
  not_tracked: "არ აღირიცხება",
} satisfies Record<CostBasis, string>;

const costRule = {
  received_avg: "მიღებული პარტიების საშუალო",
  manual: "ხელით შეყვანილი",
  latest_batch: "ბოლო პარტიიდან (ჯერ არ მიღებულა)",
  none: "თვითღირებულება უცნობია",
} satisfies Record<UnitCostRule, string>;

const stages = {
  needs_details: "აკლია მონაცემები",
  not_sent: "გასაგზავნი",
  sending: "იგზავნება",
  unknown: "მოწმდება",
  registered: "Westore-შია",
  in_delivery: "გზაშია",
  delivered: "ჩაბარდა",
  returning: "ბრუნდება",
  returned: "დაბრუნდა",
  cancelled: "გაუქმდა",
  other: "სხვა",
} satisfies Record<DashStage, string>;

const outcomes = {
  pending: "მოლოდინში",
  delivered: "მიწოდებული",
  cancelled: "გაუქმებული",
  lost: "დაკარგული",
  recovered: "აღდგენილი",
  excluded: "არ ითვლება",
} satisfies Record<OrderOutcome, string>;

const exclusionReasons = {
  backfill: "ჩატებიდან აღდგენილი ისტორია",
  test: "სატესტო",
  unknown_status: "უცნობი სტატუსი",
} satisfies Record<NonNullable<ExclusionReason>, string>;

const restock = {
  stockout_risk: "შეიძლება ამოიწუროს",
  order_now: "შეუკვეთეთ ახლა",
  order_soon: "მალე შესაკვეთი",
  ok: "საკმარისია",
  no_demand: "მოთხოვნა არ არის",
} satisfies Record<RestockStatus, string>;

const botStatuses = {
  sent: "უპასუხა",
  sent_fallback: "ბოდიშის მესიჯი",
  failed: "ვერ გაიგზავნა",
  owner_answered: "მფლობელმა უპასუხა",
  blocked_by_meta: "Meta-მ შეზღუდა",
  abandoned: "შეწყდა",
  stuck: "გაჭედილია",
  pending: "მუშავდება",
  none: "პასუხი არ ჩაწერილა",
} satisfies Record<BotCoverageKey, string>;

export const HOME_LABELS = {
  title: "მიმოხილვა",
  description: "გაყიდვები, მოგება, მიწოდება, მარაგი და რეკლამა — ერთ გვერდზე.",
  nav,
  navAria: "გვერდის სექციები",
  periods,
  periodCaption,
  periodLabel: "პერიოდი",
  vs,

  common: {
    loading: "იტვირთება…",
    loadError: (title: string) => `„${title}“ ვერ ჩაიტვირთა.`,
    retry: "თავიდან ცდა",
    errorCode: (digest: string) => `კოდი: ${digest}`,
    empty: "მონაცემები ჯერ არ არის",
    numbers: "ციფრები",
    details: "დეტალები",
    more: "მეტი",
    total: "სულ",
    other: "სხვა",
    unknown: "უცნობი",
    incomplete: "არასრული",
    estimateBadge: "დაახლ.",
    stale: "მოძველებული",
    partial: "დაუსრულებელი",
    today: "დღეს",
    /** "As of 14:05" — for memoised or synced data that is not live. */
    asOf: (time: string) => `${time}-ის მონაცემებით`,
    tileLink: (label: string) => `${label} — დეტალები`,
  },

  units: {
    pieces: "ც.",
    minutes: "წთ",
    hours: "სთ",
    days: "დღე",
  },

  /** Age phrases, one per unit because of the genitive (see the grammar note above). */
  ago: {
    justNow: "ახლახან",
    minutes: (n: number) => `${n} წთ-ის წინ`,
    hours: (n: number) => `${n} სთ-ის წინ`,
    days: (n: number) => `${n} დღის წინ`,
  },

  delta: {
    new: "ახალი",
    srUp: (pct: string, vsLabel: string) => `${pct}-ით მეტი, ${vsLabel}`,
    srDown: (pct: string, vsLabel: string) => `${pct}-ით ნაკლები, ${vsLabel}`,
    srFlat: (vsLabel: string) => `უცვლელია, ${vsLabel}`,
    srNew: "ახალი — წინა პერიოდში არ ყოფილა",
    good: "კარგია",
    bad: "ცუდია",
  },

  kpi: {
    revenue: {
      label: "შემოსავალი (მიწოდებული)",
      caption: (delivered: number) => `${delivered} მიწოდებული შეკვეთა`,
    },
    orders: {
      label: "შეკვეთები",
      caption: (bookedGel: string, lost: number) => `${bookedGel} გაფორმებული · ${lost} დაკარგული`,
    },
    profit: {
      label: "მოგება (დაახლ.)",
      unknownCost: (units: number) => `თვითღირებულება უცნობია ${units} ერთეულზე`,
      noRate: "კურსის გარეშე ვერ ითვლება",
    },
    adSpend: {
      label: "რეკლამის ხარჯი",
      /** "$30.37 · 1$ = 2.60 ₾ (ეროვნული ბანკი, 29 ოქტ)". */
      caption: (native: string, rate: string, source: string) => `${native} · 1$ = ${rate} (${source})`,
      noRate: (native: string) => `${native} · კურსი ჯერ არ არის`,
    },
    costPerSale: {
      label: "ხარჯი ერთ გაყიდვაზე",
      caption: "ორგანული შეკვეთების ჩათვლით",
    },
    codInTransit: {
      label: "გზაში მყოფი თანხა",
      caption: (parcels: number, oldestDays: number) => `${parcels} ამანათი · უძველესი ${oldestDays} დღის`,
      unavailable: "გამოჩნდება Westore-ის სინქრონიზაციის შემდეგ",
    },
    newChats: {
      label: "ახალი ჩატები",
      caption: (fromAds: number) => `Meta-ს მიხედვით რეკლამიდან: ${fromAds}`,
    },
    chatToOrder: {
      label: "ჩატი → შეკვეთა",
      caption: (ordered: number, chats: number) => `${ordered} შეკვეთა ${chats} ჩატიდან`,
    },
  },

  todo: {
    allClear: "ყველაფერი რიგზეა — გასაკეთებელი არაფერია.",
    showAll: (n: number) => `ყველას ჩვენება (${n})`,
    count: (n: number) => `${n} გასაკეთებელი`,
    oldest: (age: string) => `უძველესი: ${age}`,
    orderRef: (orderNumber: number, age: string) => `#${orderNumber} · ${age}`,
    restockLoading: "მარაგის გეგმა იტვირთება…",
    severity,
    kinds: todoKinds,
    westoreAttention,
  },

  links: {
    orders: "ყველა შეკვეთა",
    conversations: "ჩატები",
    allChats: "ყველა ჩატი",
    campaigns: "ყველა კამპანია",
    inventory: "მარაგი",
    purchasing: "შესყიდვები",
    settingsFx: "კურსის მითითება",
    settingsCosts: "თვითღირებულების შეყვანა",
    westoreCabinet: "Westore-ის კაბინეტი",
  },

  sales: {
    chartTitleDaily: "შეკვეთები დღეების მიხედვით",
    chartTitleWeekly: "შეკვეთები კვირების მიხედვით",
    series: {
      delivered: "მიწოდებული",
      pending: "მოლოდინში",
      cancelled: "გაუქმებული",
      lost: "დაკარგული",
    },
    show: "ჩვენება",
    toggle: { count: "რაოდენობა", gel: "თანხა" },
    aov: "საშუალო შეკვეთა",
    mixTitle: "საიდან მოდის შეკვეთები",
    bySource: "წყარო",
    byChannel: "არხი",
    /** Order.source values (lib/sales/orders.ts); unknown values fall back to common.other. */
    source: {
      bot: "ბოტი",
      "bot-safety-net": "ბოტი (ავტომატური დაზღვევა)",
      dashboard: "თქვენ დაამატეთ",
      "bot-safety-net-lost": "აღდგენილი დაკარგული გაყიდვა",
    } as Record<string, string>,
    /** Order.channel values (lib/sales/orderDto.ts ORDER_CHANNELS + the bot's channels). */
    channel: {
      messenger: "Messenger",
      website: "ვებსაიტი",
      phone: "ტელეფონი",
      "walk-in": "ადგილზე",
    } as Record<string, string>,
    summary: (period: string, orders: number, gel: string) => `${period}: ${orders} შეკვეთა, ${gel}`,
    weekOf: (date: string) => `${date}-ის კვირა`,
    todayPartial: "დღეს — ჯერ არ დასრულებულა",
    outsidePeriod: "პერიოდს გარეთ",
    beforeTracking: "შეკვეთები ჯერ არ აღირიცხებოდა",
    empty: "ამ პერიოდში შეკვეთები არ არის",
    table: { date: "თარიღი", week: "კვირა", month: "თვე", total: "სულ" },
  },

  pnl: {
    waterfallTitle: "მოგება ამ პერიოდში",
    monthlyTitle: "თვეების მიხედვით",
    lines: pnlLines,
    grossMargin: "მთლიანი მარჟა",
    ofRevenue: (pct: string) => `${pct} შემოსავლიდან`,
    /** Profit when some cost is unknown: the true figure can only be lower. */
    atMost: (gel: string) => `≤ ${gel}`,
    unknownCost: (units: number) => `თვითღირებულება უცნობია ${units} ერთეულზე`,
    loss: "ზარალი",
    soFar: "ჯერჯერობით",
    series: { revenue: "შემოსავალი", profit: "მოგება" },
    deliveryEstimate: (tbilisi: string, region: string, village: string) =>
      `შეფასება Westore-ის ტარიფით: თბილისი ${tbilisi} · რეგიონი ${region} · სოფელი ${village}`,
    codFeeEstimate: (pct: string) => `${pct} აღებული თანხიდან`,
    storageFromSnapshot: "Westore-ის საწყობის დავალიანებიდან",
    adsInGel: "რეკლამის ხარჯი ლარში, ეროვნული ბანკის კურსით",
    summary: (revenue: string, profit: string) => `შემოსავალი ${revenue}, მოგება ${profit}`,
  },
  tags,
  costRule,
  poRef: (poNumber: number) => `PO #${poNumber}`,

  delivery: {
    pipelineTitle: "ახლა",
    stages,
    deliveredInPeriod: "ჩაბარდა ამ პერიოდში",
    returnedInPeriod: "დაბრუნდა ამ პერიოდში",
    numbersTitle: "მიწოდების მაჩვენებლები",
    medianDays: "მიწოდების დრო (მედიანა)",
    p90Days: "მიწოდების დრო (90%)",
    returnRate: "დაბრუნების წილი",
    codCollected: "აღებული თანხა",
    westoreCosts: "Westore-ის ხარჯები",
    moneyTitle: "Westore-ის ფინანსები",
    money: {
      monthCod: "ამ თვეში აღებული თანხა",
      commission: "საკომისიო",
      payout: "ჩასარიცხი",
      deliveryCost: "მიწოდების ღირებულება",
      warehouseDebt: "საწყობის დავალიანება",
      transportDebt: "ტრანსპორტის დავალიანება",
      monthNet: "ამ თვის წმინდა",
      invoicesPayable: "გადასახდელი ინვოისები",
      notPaidOut: "ჯერ არ ჩარიცხულა",
    },
    summary: (parcels: number, gel: string) => `გზაშია ${parcels} შეკვეთა, ${gel}`,
    noFeed: "Westore-ის სტატუსები გამოჩნდება სინქრონიზაციის ჩართვის შემდეგ.",
    noSnapshot: "Westore-ის ფინანსები ჯერ არ წაკითხულა.",
  },

  cameras: {
    columns: {
      model: "მოდელი",
      units: "გაიყიდა",
      revenue: "შემოსავალი",
      avgPrice: "საშუალო ფასი",
      unitCost: "თვითღირებულება",
      kitAddon: "ნაკრების დამატება",
      margin: "მარჟა ერთეულზე",
      stock: "მარაგი",
      onOrder: "შეკვეთილი",
      westoreStock: "Westore-ში",
      cover: "ეყოფა",
      lost: "დაკარგული",
    },
    accessories: "აქსესუარები და საჩუქრები",
    soldLine: (units: number) => `${units} გაიყიდა`,
    avgLine: (gel: string) => `საშ. ${gel}`,
    marginLine: (gel: string, pct: string) => `მარჟა ${gel} (${pct})`,
    stockLine: (units: number) => `მარაგი ${units}`,
    onOrderLine: (units: number) => `+${units} შეკვეთილი`,
    westoreLine: (units: number) => `Westore-ში ${units}`,
    coverLine: (days: string) => `ეყოფა ~${days}`,
    lostLine: (units: number) => `დაკარგული ${units}`,
    oversold: "მინუსშია",
    totals: "სულ",
    inventoryAtCost: "მარაგის ღირებულება (თვითღირებულებით)",
    planAsOf: (time: string) => `მარაგის გეგმა ${time}-ის მონაცემებით`,
    planError: "მარაგის გეგმა ვერ ჩაიტვირთა — დარჩენილი დღეები არ ჩანს.",
    restock,
    footnote: "ითვლება ამ პერიოდში გაფორმებული შეკვეთები; მოგებაში — მხოლოდ მიწოდებული.",
    kitNote: "ნაკრების მთელი ფასი კამერას ეკუთვნის; ბარათის თვითღირებულება კამერისას ემატება.",
    empty: "ამ პერიოდში კამერა არ გაყიდულა",
  },

  ads: {
    funnelTitle: "ჩატიდან ჩაბარებამდე",
    funnel: { chats: "ახალი ჩატები", ordered: "შეუკვეთეს", delivered: "ჩაბარდა" },
    efficiencyTitle: "ეფექტიანობა",
    costPerChat: "ხარჯი ერთ ჩატზე",
    costPerOrder: "ხარჯი ერთ შეკვეთაზე",
    costPerDelivered: "ხარჯი ერთ ჩაბარებულზე",
    dailyTitle: "დღიური ხარჯი და ჩატები",
    /** The 90-day view draws weeks, not days. */
    weeklyTitle: "ხარჯი და ჩატები კვირების მიხედვით",
    series: { spend: "ხარჯი", metaChats: "Meta-ს ჩატები" },
    scope: (tnlu: string, other: string, unattributed: string) =>
      `TNLU-ს რეკლამა: ${tnlu}. სხვა ბიზნესების რეკლამა იმავე ანგარიშზე: ${other} — არ ითვლება. პოსტთან დაუკავშირებელი: ${unattributed}.`,
    topCampaigns: "საუკეთესო კამპანიები",
    /** Meta campaign effective statuses; unknown values fall back to common.other. */
    campaignStatus: {
      ACTIVE: "აქტიური",
      PAUSED: "შეჩერებული",
      ARCHIVED: "დაარქივებული",
      DELETED: "წაშლილი",
    } as Record<string, string>,
    campaignLine: (chats: number, costPerChat: string) => `${chats} ჩატი · ${costPerChat} ერთ ჩატზე`,
    more: "მეტი",
    impressions: "ჩვენებები",
    clicks: "დაწკაპუნებები",
    ctr: "CTR",
    leadForms: "ლიდების ფორმები",
    costPerLead: "ხარჯი ერთ ლიდზე",
    followers: "გამომწერები",
    followersChange: "ცვლილება 30 დღეში",
    activeCampaigns: "აქტიური კამპანიები",
    rateSource: { nbg: "ეროვნული ბანკი", manual: "ხელით", identity: "ლარი" },
    /** "ეროვნული ბანკი, 29 ოქტ" — the rate's source and the day it is valid for. */
    rateSourceOn: (source: string, date: string) => `${source}, ${date}`,
    noRate: "კურსი ჯერ არ არის",
    accountTz: (tz: string) => `რეკლამის დღეები ითვლება ${tz}-ის დროით`,
    noPageId: "Facebook-ის გვერდი არ არის მითითებული — TNLU-ს რეკლამა ვერ გამოიყოფა.",
    restated: "ბოლო დღეების მონაცემები Meta-მ შეიძლება ჯერ შეცვალოს.",
    summary: (spend: string, chats: number) => `ხარჯი ${spend}, ${chats} ჩატი`,
    empty: "ამ პერიოდში რეკლამა არ ყოფილა",
  },

  bot: {
    coverageTitle: "Messenger-ზე პასუხები",
    statuses: botStatuses,
    caption: "მხოლოდ Messenger — ვებსაიტის პასუხები ცალკე არ იწერება.",
    summary: (answered: number, total: number) => `${total} შეტყობინებიდან ბოტმა ${answered}-ს უპასუხა`,
    commentsTitle: "კომენტარებზე პასუხები",
    comments: (n: number) => `${n} პასუხი კომენტარზე`,
    empty: "ამ პერიოდში კლიენტებს არ მოუწერიათ",
  },

  /**
   * The Chats section: what each finished chat of the last 7 days was (lib/dashboard/chatLabels).
   * Category names are CATEGORY_KA in lib/chatLabels/categories.ts, shared with the MCP tools.
   * "7" is CHAT_LABEL_PERIOD ("7d") there; its test keeps the two in step.
   */
  chats: {
    title: "ჩატები კატეგორიების მიხედვით",
    summary: (chats: number) => `ბოლო 7 დღე: ${chats} დასრულებული ჩატი`,
    /** Category issue, or a sale whose customer reported a problem (isIssue). */
    issues: (chats: number) => `${chats} ჩატი პრობლემით`,
    hotLeads: (chats: number) => `${chats} ცხელი ლიდი შეკვეთის გარეშე`,
    caption: "ჩატი კატეგორიას იღებს ბოლო შეტყობინებიდან 24 საათის შემდეგ, ამიტომ დღევანდელი ჩატები ჯერ არ ჩანს.",
    noLabelsYet: "ჩატებს კატეგორიები ჯერ არ მინიჭებია. ჩატი კატეგორიას იღებს ბოლო შეტყობინებიდან 24 საათის შემდეგ.",
    noChats: "ბოლო 7 დღეში დასრულებული ჩატი არ არის.",
  },

  chart: {
    partialBucket: "დაუსრულებელი",
    beforeTracking: "ჯერ არ აღირიცხებოდა",
    sparkline: (label: string) => `${label}: დღიური დინამიკა`,
  },

  outcomes,
  exclusionReasons,

  /** Footnotes. The tracking one is a function of the formatted date ("24 ოქტ"). */
  notes: {
    trackingSince: (date: string) => `შეკვეთები აღირიცხება ${date}-დან`,
    backfillExcluded: (n: number) => `${n} ძველი შეკვეთა, ჩატებიდან აღდგენილი, არ ითვლება`,
    testExcluded: (n: number) => `${n} სატესტო შეკვეთა არ ითვლება`,
    unknownStatus: (n: number) => `${n} შეკვეთას უცნობი სტატუსი აქვს და არ ითვლება`,
    deliveredWithoutDate: (n: number) =>
      `${n} მიწოდებულ შეკვეთას მიწოდების თარიღი არ აქვს — აღებულია ბოლო ცვლილების დრო`,
    lowerBound: "გაუქმებული და დაკარგული — სულ მცირე ამდენი (წაშლილი შეკვეთები არ ჩანს)",
    priorHidden: "შედარება არ ჩანს: წინა პერიოდში შეკვეთები ჯერ არ აღირიცხებოდა",
    dayDeltaHidden: "დღის შედარება არ ჩანს — დღე ჯერ არ დასრულებულა",
  },
} as const;

export type HomeLabels = typeof HOME_LABELS;

/** The dictionary; a function so a second language can slot in later without touching callers. */
export function homeLabels(): HomeLabels {
  return HOME_LABELS;
}

/** A label for an open-ended key (a stage, source, channel or kind a newer writer added), never blank. */
export function labelOf(map: Readonly<Record<string, string>>, key: string | null | undefined, fallback: string): string {
  return (key != null && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined) ?? fallback;
}

export function stageLabel(stage: string | null | undefined): string {
  return labelOf(stages, stage, stages.other);
}

/** The reason line for a shipment's attention code; never blank, even for a code added later. */
export function attentionLabel(code: string | null | undefined): string {
  return labelOf(westoreAttention, code, todoKinds.westore_attention.title);
}

export function todoKindLabel(kind: string): { title: string; hint: string } {
  return Object.prototype.hasOwnProperty.call(todoKinds, kind)
    ? todoKinds[kind as TodoKind]
    : { title: HOME_LABELS.common.other, hint: "" };
}
