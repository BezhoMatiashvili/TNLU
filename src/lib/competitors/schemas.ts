import { z } from "zod";
import { defineQuestions, type Answers } from "@/lib/competitors/models";

/**
 * Every model contract of the competitor pipeline, in one place.
 *
 * Division of labour (see models.ts): Gemini reads the creative and writes down FACTS (AdReading);
 * Jev makes the typed JUDGEMENTS about those facts (AD_QUESTIONS); code turns the judgements into
 * winner-vs-loser statistics (insights.ts); Gemini then explains the statistics (InsightReport) and
 * writes new ads from them (AdVariants).
 *
 * Gemini schemas use `.nullable()`, never `.optional()`: its strict structured output requires every
 * property, so "not in the ad" has to be an explicit null.
 */

// ─── Gemini: what is in the ad ───────────────────────────────────────────────────────────

const Scene = z.object({
  startSec: z.number().nullable().describe("Scene start in seconds (null for an image)."),
  endSec: z.number().nullable(),
  shot: z
    .string()
    .describe("English: shot type and what is visible — e.g. 'close-up of the camera on a fence', 'phone app live view', 'woman talking to camera', 'text card'."),
  onScreenText: z.string().nullable().describe("Text overlaid during this scene, verbatim, original language."),
  speech: z.string().nullable().describe("Words spoken during this scene, verbatim, original language."),
});

export const AdReading = z.object({
  productShown: z
    .string()
    .describe("What the ad sells, in English, as specifically as the ad itself says (e.g. 'solar 4G rotating camera with two lenses')."),
  productModel: z.string().nullable().describe("Model or brand name if the ad states one, else null."),
  hook: z.object({
    verbatim: z.string().describe("The opening: first line of text, or what is said/shown in the first ~3 seconds. Verbatim, original language."),
    english: z.string().describe("The opening, in English."),
    visual: z.string().describe("English: what the viewer SEES in the first ~3 seconds (or the image at a glance)."),
  }),
  timeline: z
    .array(Scene)
    .describe("Video: EVERY scene/shot in order with times. Image: one entry with null times describing the image."),
  audio: z.object({
    hasVoiceover: z.boolean(),
    voice: z
      .string()
      .nullable()
      .describe("English: who speaks and how — gender, age, native/accented, calm/energetic, and whether it sounds like text-to-speech. null if no speech."),
    voiceoverTranscript: z.string().nullable().describe("All spoken words, verbatim in the original language (up to ~200 words)."),
    voiceoverEnglish: z.string().nullable().describe("The spoken words translated to English."),
    music: z.string().nullable().describe("English: music genre, mood and energy, or null if none."),
    soundEffects: z.string().nullable().describe("English: notable sound effects (alarm, whoosh, notification), or null."),
    subtitles: z.boolean().describe("Are the spoken words shown as captions/subtitles?"),
  }),
  timing: z.object({
    productFirstSeenSec: z.number().nullable().describe("Second the product first appears (0 for an image)."),
    priceFirstShownSec: z.number().nullable().describe("Second a price first appears on screen or is said; null if never."),
    callToActionSec: z.number().nullable().describe("Second the viewer is first told what to do (order, message); null if never in the creative."),
    brandOrLogoSec: z.number().nullable().describe("Second the seller's name/logo first appears; null if never."),
    durationSec: z.number().nullable().describe("Video length in seconds; null for an image."),
  }),
  visuals: z.object({
    showsCameraFootage: z.boolean().describe("Does it show video recorded BY the security camera (typical fisheye/night/timestamped footage)?"),
    showsPhoneApp: z.boolean().describe("Does it show the phone app / live view on a phone screen?"),
    people: z.string().nullable().describe("English: who appears and what they do, or null if nobody."),
    setting: z.string().describe("English: where it is filmed — village yard, apartment, shop, studio, stock footage..."),
    productionNotes: z
      .string()
      .describe("English, concrete observations only: lighting, camera stability, editing polish, image sharpness, stock vs original footage, watermarks."),
    textDensity: z.enum(["none", "light", "heavy"]).describe("How much overlaid text the creative carries."),
    orientation: z.enum(["vertical", "square", "horizontal", "unknown"]),
  }),
  offer: z.object({
    pricesGel: z.array(z.number()).describe("Every price stated anywhere in the ad, in GEL (lari, ₾)."),
    oldPriceGel: z.number().nullable().describe("A crossed-out / 'was' price, if shown."),
    discountPercent: z.number().nullable(),
    terms: z
      .array(z.string())
      .describe("English: every concrete offer term — free delivery, pay on delivery, warranty length, gifts or included items, installments, deadline."),
    callToAction: z.string().nullable().describe("What the ad asks the viewer to do, in English."),
  }),
  claims: z.array(z.string()).describe("English: concrete product features/claims stated (night vision, 2K, SIM card, solar, app name, ...)."),
  summary: z.string().describe("Two English sentences: what is sold, and how the ad tries to sell it."),
});
export type AdReading = z.infer<typeof AdReading>;

// ─── Jev: judgements about an ad ─────────────────────────────────────────────────────────

const yes = (question: string, whenTrue: string, whenFalse: string) =>
  ({ type: "noul", instructions: question, criteria: { true: whenTrue, false: whenFalse } }) as const;

const RELEVANT = yes(
  "Does this ad sell a security or surveillance camera, or a kit/accessory for one?",
  "It sells a CCTV, Wi-Fi, 4G/SIM, solar, rotating (PTZ), hidden, doorbell, dash or trail camera, or a kit or memory card for one.",
  "It sells something else: phones, drones, photography cameras, repair services, refrigeration chambers, cars, courses.",
);

const PRODUCT_TYPE = {
  type: "choice",
  instructions: "Which product does the ad mainly sell?",
  criteria: {
    solar_4g: "Solar-panel camera that works over a 4G SIM card, no Wi-Fi or mains power needed.",
    sim_4g: "4G / SIM-card camera without a solar panel.",
    wifi_outdoor: "Outdoor Wi-Fi camera (fixed or rotating) that needs Wi-Fi.",
    wifi_indoor: "Indoor Wi-Fi home camera (baby, pet, room camera).",
    cctv_kit: "Wired CCTV/NVR system with several cameras and a recorder.",
    dash_cam: "Car dash camera / video registrator.",
    trail_cam: "Hunting / trail / forest camera that takes photos when motion passes.",
    hidden_mini: "Hidden or mini spy camera.",
    doorbell: "Video doorbell or door-viewer camera.",
    other_camera: "Some other camera product or camera accessory.",
    not_camera: "Not a camera product at all.",
  },
} as const;

/**
 * Cheap text-only gate (~0.4s, ~$0.0002): run on every scraped ad BEFORE any media is downloaded,
 * so Gemini only ever watches ads that actually sell cameras.
 */
export const GATE_QUESTIONS = defineQuestions({ relevant: RELEVANT, productType: PRODUCT_TYPE });
export type GateDecisions = Answers<typeof GATE_QUESTIONS>;

/** The full judgement set, asked about the ad's text plus Gemini's reading of its creative. */
export const AD_QUESTIONS = defineQuestions({
  relevant: RELEVANT,
  productType: PRODUCT_TYPE,
  hookType: {
    type: "choice",
    instructions: "How does the ad open (its first line or first seconds)?",
    criteria: {
      problem_fear: "Opens with a threat or worry: theft, break-in, not knowing what happens at the house.",
      question: "Opens by asking the viewer a question.",
      price_or_discount: "Opens with a price, a discount or a sale.",
      feature_novelty: "Opens with a striking feature or 'new product' announcement.",
      demonstration: "Opens by showing the camera working or its recorded footage.",
      social_proof: "Opens with reviews, ratings, number of customers or testimonials.",
      story_scenario: "Opens with a relatable little story or everyday situation.",
      urgency: "Opens with scarcity or a deadline: last units, today only.",
      plain_statement: "Opens with a plain product name or description.",
    },
  },
  primaryAngle: {
    type: "choice",
    instructions: "What is the main reason to buy that the ad pushes?",
    criteria: {
      theft_protection: "Protect property from theft or break-ins.",
      watch_loved_ones: "Keep an eye on children, elderly parents or pets.",
      remote_property: "Watch a country house, dacha, village house, farm or construction site from afar.",
      autonomy_no_wifi_power: "Works with no Wi-Fi and no electricity (SIM card, solar, battery).",
      smart_features: "Smart features: phone app, AI detection, two-way audio, rotation, night vision.",
      price_value: "Low price, discount or value for money.",
      business_security: "Protect a shop, office or business.",
      gift: "A gift idea.",
    },
  },
  tone: {
    type: "choice",
    instructions: "What is the overall tone of the ad?",
    criteria: {
      urgent_salesy: "Pushy sales tone: many exclamation marks, 'hurry', 'don't miss'.",
      fear_based: "Plays on fear and worst-case scenarios.",
      informative: "Calm, factual, explains features.",
      friendly: "Warm, casual, conversational.",
      premium: "Polished, brand-like, quality-focused.",
    },
  },
  voiceStyle: {
    type: "choice",
    instructions: "What is the voice in the ad like?",
    criteria: {
      none: "Nobody speaks.",
      tts_robotic: "Synthetic text-to-speech voice.",
      calm_trustworthy: "Calm, trustworthy human voice.",
      energetic_salesy: "Energetic, fast, salesy human voice.",
      personal_story: "A person speaking personally, like a customer or the owner.",
    },
  },
  creativeStyle: {
    type: "choice",
    instructions: "What kind of creative (image or video) does the ad use?",
    criteria: {
      real_footage: "Shows the camera's own recorded footage or its phone-app screen.",
      ugc_phone: "Casual phone-filmed video, as if by a real user or seller.",
      presenter: "A person talks to the camera presenting the product.",
      studio_product: "Clean product shots or a product video on a plain background.",
      graphic_design: "Designed static graphic: product cut-out with text, badges and prices.",
      mixed: "A mix of several of these.",
    },
  },
  showsPrice: yes("Does the ad state the price?", "A price in GEL appears in the text or on the creative.", "No price is given anywhere."),
  showsDiscount: yes("Does the ad advertise a discount or sale?", "It shows a discount, sale, crossed-out price or percent off.", "No discount is mentioned."),
  freeDelivery: yes("Does the ad promise free delivery?", "Free delivery is stated.", "Free delivery is not stated."),
  payOnDelivery: yes("Does the ad say you can pay on delivery / pay the courier?", "Pay-on-delivery (cash to courier) is stated.", "Not stated."),
  warranty: yes("Does the ad mention a warranty or guarantee?", "A warranty or guarantee is mentioned.", "Not mentioned."),
  giftOrBundle: yes("Does the ad include a gift or bundled extra (memory card, installation, second camera)?", "An extra item or service is included.", "Nothing extra is included."),
  installments: yes("Does the ad offer installments or monthly payments?", "Installments / monthly payment is offered.", "Not offered."),
  urgency: yes("Does the ad use a deadline or limited stock?", "It says limited time, limited stock, or 'today only'.", "No deadline or scarcity."),
  socialProof: yes("Does the ad use social proof?", "It shows ratings, reviews, testimonials or customer counts.", "No social proof."),
  specsList: yes("Does the ad list product specifications (a bullet or emoji list of features)?", "It lists several specs/features point by point.", "It does not list specs."),
  appControl: yes("Does the ad mention watching or controlling it from a phone?", "Phone app / remote viewing is mentioned.", "Not mentioned."),
  nightVision: yes("Does the ad mention night vision?", "Night vision / seeing in the dark is mentioned.", "Not mentioned."),
  noWifiNeeded: yes("Does the ad say it works without Wi-Fi or without electricity?", "It says no Wi-Fi and/or no power needed.", "Not stated."),
  productInFirst3s: yes(
    "Is the product clearly visible within the first 3 seconds?",
    "The product is shown by second 3 (always true for an image showing it).",
    "The product appears later or not at all.",
  ),
  localFeel: yes(
    "Does the ad feel made for Georgia specifically?",
    "Georgian speech or text written naturally, Georgian people, places or situations.",
    "Generic or foreign material with Georgian text pasted on, or machine-translated copy.",
  ),
  messageCta: yes("Does the ad ask people to send a message (Messenger / write to us)?", "The call to action is to message the page.", "It asks for something else (website, call) or nothing."),
  hookStrength: {
    type: "score",
    instructions: "How strongly does the opening grab a Georgian homeowner scrolling their feed?",
    criteria: [
      "Weak: generic, easy to scroll past",
      "Average: relevant but ordinary",
      "Strong: specific and attention-grabbing",
      "Excellent: stops the scroll immediately",
    ],
  },
  offerClarity: {
    type: "score",
    instructions: "How clear is it what you get, for what price, and how to buy?",
    criteria: [
      "Unclear: product, price or next step missing",
      "Partly clear",
      "Clear",
      "Crystal clear: product, price, terms and next step all obvious",
    ],
  },
  productionQuality: {
    type: "score",
    instructions: "Judging from the production notes, how polished is the creative?",
    criteria: ["Low: amateurish or cluttered", "Acceptable", "Good", "Professional"],
  },
  pacing: {
    type: "score",
    instructions: "How fast is the video paced (scene changes per second, energy)?",
    criteria: ["Static image or one long shot", "Slow", "Moderate", "Fast, many quick cuts"],
  },
  musicEnergy: {
    type: "score",
    instructions: "How energetic is the music?",
    criteria: ["No music", "Calm", "Moderate", "High-energy"],
  },
});
export type AdDecisions = Answers<typeof AD_QUESTIONS>;

/** The subset of Jev answers stored per ad (probabilities kept, so the UI can show confidence). */
export type StoredAdAnalysis = {
  reading: AdReading;
  decisions: AdDecisions;
  visionModel: string;
  decisionModel: string;
  /** Which media Gemini actually saw — "video", "image" or "text" (thumbnail download failed). */
  sawMedia: "video" | "image" | "text";
  costUsd: number | null;
};

// ─── Jev: is this advertiser a competitor? ───────────────────────────────────────────────

export const PAGE_QUESTIONS = defineQuestions({
  sellsSecurityCameras: yes(
    "Does this advertiser sell security or surveillance cameras to people in Georgia?",
    "Its ads sell CCTV, Wi-Fi, 4G/SIM, solar, rotating, hidden, doorbell, dash or trail cameras (even if it also sells other things).",
    "Its camera-related ads are about something else: phone cameras, drones, photography cameras, camera repair, refrigeration 'chambers', car services, or it sells no cameras.",
  ),
  focus: {
    type: "choice",
    instructions: "What kind of seller is this advertiser?",
    criteria: {
      camera_specialist: "Mainly sells security cameras / smart-home security.",
      gadget_shop: "Online gadget shop selling many trending products, cameras among them.",
      electronics_retailer: "Large electronics or phone retailer with a wide catalogue.",
      installer_service: "Security installation company or service provider.",
      unrelated: "Not a camera seller at all.",
    },
  },
});

// ─── Gemini: new search terms ────────────────────────────────────────────────────────────

export const KeywordSuggestions = z.object({
  terms: z
    .array(
      z.object({
        term: z.string().describe("A short search phrase (1-3 words) a Georgian seller would put in such an ad."),
        why: z.string().describe("English, a few words."),
      }),
    )
    .describe("Up to 12 NEW terms, none of which are in the already-searched list."),
});

// ─── Gemini: what separates winners from losers ──────────────────────────────────────────

export const InsightReport = z.object({
  headline: z.string().describe("One sentence: the single most important thing that separates winning ads from losing ones."),
  differentiators: z
    .array(
      z.object({
        finding: z.string().describe("What winners do differently, in plain English."),
        evidence: z.string().describe("The numbers from the statistics that show it (e.g. '71% of winners vs 22% of losers')."),
        strength: z.enum(["strong", "moderate", "weak"]).describe("How much the data supports it, given sample sizes."),
        exampleAdIds: z.array(z.string()).describe("adArchiveIds of ads that illustrate it."),
      }),
    )
    .describe("3-7 findings, strongest first."),
  copyThis: z.array(z.string()).describe("Concrete things TNLU's own ads should do, each one sentence."),
  avoidThis: z.array(z.string()).describe("Concrete things to avoid, each one sentence."),
  opportunities: z.array(z.string()).describe("Angles, offers or products competitors under-use that TNLU could own."),
  pricing: z.string().describe("What the competitor price points and offers look like, and how TNLU's prices compare."),
  competitors: z
    .array(z.object({ name: z.string(), positioning: z.string(), standoutTactic: z.string() }))
    .describe("The most important competitors, one line each."),
  caveats: z.array(z.string()).describe("Limits of this analysis (sample size, proxy metrics)."),
});
export type InsightReport = z.infer<typeof InsightReport>;

// ─── Gemini: new ads for our products ────────────────────────────────────────────────────

export const AdVariants = z.object({
  variants: z
    .array(
      z.object({
        name: z.string().describe("Short English label for this variant, e.g. 'Dacha fear hook + real footage'."),
        angle: z.string().describe("English: the angle/hook strategy."),
        primaryText: z.string().describe("The ad's main text, in natural Georgian, ready to paste into Ads Manager."),
        headline: z.string().describe("Georgian headline, max ~40 characters."),
        cta: z.enum(["SEND_MESSAGE", "SHOP_NOW", "ORDER_NOW", "LEARN_MORE", "CALL_NOW"]),
        creativeBrief: z.string().describe("English: exactly what image or video to produce — shots, on-screen text, first 3 seconds."),
        videoScript: z
          .string()
          .nullable()
          .describe("If the creative is a video: a short scene-by-scene script with Georgian voiceover lines; else null."),
        whyItShouldWin: z.string().describe("English: which winning patterns from the evidence it uses and why."),
        basedOnAdIds: z.array(z.string()).describe("adArchiveIds of the competitor ads it borrows from."),
      }),
    )
    .describe("3 distinct variants."),
});
export type AdVariants = z.infer<typeof AdVariants>;
