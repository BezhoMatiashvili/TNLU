import { z } from "zod";
import { defineQuestions, type Answers } from "@/lib/competitors/models";
import { AD_QUESTIONS, type AdReading } from "@/lib/competitors/schemas";

/**
 * Competitor ad intelligence — ANALYSIS TAXONOMY v2 (analysisVersion 2). Model ids live in models.ts.
 *
 * Division of labour, unchanged from v1 and made stricter:
 *   - Gemini WATCHES and READS: observable facts only (verbatim text, times, what is shown/heard, the offer).
 *       Call A  CreativeReading   video/image + ad text + ffmpeg pacing  → hook, beats, audio, people, demos, proof…
 *       Call B  OfferCopyReading  ad text + Call A's JSON (+ the image for image ads) → offer, CTA, claims, specs…
 *     Media URLs expire, so Call A is the one chance to capture visual facts; Call B is text-only and re-runnable.
 *   - Jev JUDGES: three themed requests (creative / message / offer) of typed choice / noul / score questions,
 *     phrased in terms of ad CONTENT (not v2 field names) so they can be re-run over v1 readings too.
 *   - Code COUNTS: copy metrics, merged cut rate, STATS features, group sizes, evidence grades.
 *   - Gemini Pro EXPLAINS and WRITES: teardowns, pre-flight fixes, playbooks — code overwrites every number it cites.
 *
 * Gemini-safety rules for every schema below (strict structured output):
 *   `.nullable()` never `.optional()`; no z.record / tuples / unions of objects; no numeric min/max/int bounds;
 *   arrays capped with `.max(n)`; every closed enum has an "other"/"unknown"/"none" escape; every leaf `.describe()`d.
 *   `schemaVersion` is set in code on the stored object, never asked of the model.
 *
 * Field-use legend (comments only — never put these tags in `.describe()`, the model reads those):
 *   [S] feeds a STATS yes/no feature or numeric median   [D] descriptive: advisor / retrieval / UI
 *   [T] consumed only by the winner teardown (extracted for every ad because the media may not be retrievable later)
 */

// ─── Closed vocabularies (shared by readings, Jev prompts, teardown, playbook) ────────────

export const SHOT_TYPES = [
  "product_closeup", "hands_demo", "unboxing", "presenter_to_camera", "person_in_scene", "security_footage",
  "phone_app_screen", "text_card", "lifestyle_scene", "graphic_animation", "split_screen", "news_or_social_clip", "other",
] as const;

export const BEAT_PURPOSES = [
  "hook", "problem", "agitation", "solution_reveal", "demo", "proof", "features", "offer", "trust", "cta", "branding", "other",
] as const;

export const CAMERA_MOVES = ["static", "handheld", "pan_or_tilt", "zoom", "tracking", "screen_recording", "mixed", "unknown"] as const;

export const FOOTAGE_SOURCES = [
  "original_filmed", "security_camera_output", "phone_app_screen", "stock_or_foreign_promo", "news_or_social_clip",
  "graphic_or_animation", "unknown",
] as const;

export const PATTERN_INTERRUPTS = [
  "siren_or_strobe_light", "explosion_or_smoke", "alarm_or_loud_sound", "sudden_person_or_motion", "glitch_or_flash_transition",
  "zoom_punch_in", "face_close_to_camera", "text_slam", "unexpected_object_or_situation", "other",
] as const;

export const DEMO_FEATURES = [
  "night_vision_ir", "night_vision_color", "app_live_view", "two_way_audio", "siren_or_light_deterrence",
  "motion_alert_notification", "detection_box_tracking", "auto_tracking", "pan_tilt_rotation", "zoom", "solar_charging",
  "sim_card_insertion", "installation_mounting", "unboxing_contents", "weatherproof_test", "recording_playback",
  "dual_lens_or_multi_view", "power_cut_or_battery", "other",
] as const;

export const DEMO_EVIDENCE = [
  "real_footage_from_camera", "app_screen_recording", "physical_action", "animation_or_graphic", "stock_or_foreign_footage", "unknown",
] as const;

export const PROOF_TYPES = [
  "caught_on_camera_incident", "customer_testimonial", "review_or_comment_screenshot", "star_rating", "sales_or_customer_count",
  "certificate_or_standard", "news_or_press", "before_after_comparison", "live_stress_test", "expert_or_installer",
  "physical_store_or_address", "warranty_card_or_document", "other",
] as const;

export const SETTINGS = [
  "village_or_rural_house", "private_house_suburban", "city_apartment", "dacha_country_house", "farm_livestock_or_field",
  "vineyard_or_garden", "construction_site", "shop_or_business", "warehouse_or_garage", "car_or_road", "studio_or_tabletop",
  "forest_or_nature", "news_studio", "stock_or_foreign_generic", "mixed", "unknown",
] as const;

export const SOUND_EFFECTS = [
  "siren_alarm", "notification_ping", "whoosh_transition", "camera_shutter", "explosion_or_bang", "cash_register", "dog_bark",
  "glass_break", "shout_or_scream", "child_voice", "other",
] as const;

/** Grounded in 199 real objections from TNLU's Messenger conversation analyses (payment/delivery, price, trust, SIM, install…). */
export const OBJECTIONS = [
  "price_value", "trust_legitimacy", "payment_cod_prepay", "warranty_returns", "no_wifi", "no_power", "data_plan_cost",
  "installation", "app_setup_ease", "storage_card", "weather_durability", "night_or_range_performance", "device_theft",
  "delivery_speed_coverage", "other",
] as const;

export const USE_CASES = [
  "dacha_country_house", "village_house", "private_house_yard", "city_apartment", "farm_livestock", "vineyard_or_field",
  "construction_site", "shop_or_office", "warehouse_or_garage", "parking_or_car", "elderly_parents", "kids", "pets",
  "vacation_absence", "other",
] as const;

export const CLAIM_CATEGORIES = [
  "resolution_image", "night_vision", "connectivity", "power_battery_solar", "storage_recording", "app_remote_view",
  "detection_alerts", "two_way_audio", "deterrence_siren_light", "rotation_zoom_tracking", "durability_weather", "installation",
  "price_value", "service_delivery", "other",
] as const;

const COPY_SOURCES = ["copy", "headline", "voice", "on_screen"] as const;

const sec = (what: string) =>
  z
    .number()
    .nullable()
    .describe(`${what} Seconds from the start of the video, one decimal. Image: 0 if it is present anywhere in the image, null if absent.`);

const verbatim = (what: string) =>
  z.string().nullable().describe(`${what} Verbatim in the original language and script (Georgian in Georgian letters); null if there is none.`);

// ─── 1a. Gemini call A — CreativeReading (video / image) ─────────────────────────────────

export const Beat = z.object({
  startSec: z.number().nullable().describe("Beat start in seconds; null for an image."), // [D]
  endSec: z.number().nullable().describe("Beat end in seconds; null for an image."), // [D]
  purpose: z
    .enum(BEAT_PURPOSES)
    .describe(
      "The beat's job in the sales story: hook = the opening grab; problem/agitation = the threat or pain; solution_reveal = product introduced as the answer; demo = product shown working; proof = evidence it works or that others trust the seller; features = claims/specs listed; offer = price, discount, gift, terms; trust = guarantee, pay-on-delivery, real seller; cta = what to do now; branding = seller name/logo card.",
    ), // [D][T]
  shotType: z.enum(SHOT_TYPES).describe("The dominant kind of shot in this beat."), // [D][T]
  cameraMove: z.enum(CAMERA_MOVES).describe("How the filming camera moves (screen_recording for phone-screen captures, static for graphics)."), // [T]
  visual: z.string().describe("English, at most 25 words: what the viewer sees, concretely."), // [D][T]
  onScreenText: verbatim("Overlay text shown in this beat, except captions that only repeat the speech."), // [D][T]
  speech: verbatim("All words spoken in this beat, as complete sentences (a sentence belongs to the beat where it starts)."), // [D][T]
  productVisible: z.boolean().describe("Is the physical product itself on screen in this beat? Footage recorded BY a camera does not count."), // [T]
  footageSource: z.enum(FOOTAGE_SOURCES).describe("Where the footage in this beat most likely comes from."), // [S] (real footage share)
  shotCount: z.number().nullable().describe("Approximate number of distinct shots inside this beat (1 = one continuous shot); null for an image."), // [T]
});

export const CreativeReading = z.object({
  format: z
    .object({
      kind: z.enum(["video", "image", "carousel_card", "unknown"]).describe("What the model actually saw."), // [D]
      orientation: z
        .enum(["vertical_9_16", "portrait_4_5", "square", "horizontal", "unknown"])
        .describe("Frame shape as displayed (ffmpeg's aspect wins when measured)."), // [S] fallback for images
      durationSec: z.number().nullable().describe("Video length in seconds; null for an image."), // [S]
      imageLayout: z
        .enum(["product_cutout_poster", "lifestyle_photo", "collage_grid", "text_poster", "screenshot", "real_install_photo", "rendered_cgi", "not_an_image", "other"])
        .describe("For an image: its layout. For a video: not_an_image."), // [D]
      reframed: z
        .boolean()
        .describe("Is the footage letterboxed or reframed — black/blurred bars, or a horizontal video placed inside a vertical/square frame?"), // [D]
    })
    .describe("Physical format of the creative."),

  hook: z
    .object({
      firstFrame: z
        .object({
          description: z.string().describe("English, at most 25 words: exactly what the first second shows."), // [D]
          shotType: z.enum(SHOT_TYPES).describe("Kind of shot in the first second."), // [D]
          personVisible: z.boolean().describe("Is any person (or hands) visible in the first second?"), // [D]
          faceVisible: z.boolean().describe("Is a human face visible, large enough to read its expression, in the first second?"), // [S] face_first_2s
          productVisible: z.boolean().describe("Is the physical product visible in the first second? Its recorded footage does not count."), // [D]
          securityFootage: z
            .boolean()
            .describe("Is the first second footage recorded by a security camera (timestamp overlay, night/IR look, fixed high angle, fisheye)?"), // [D]
          captionText: verbatim("Text overlaid FOR the viewer in the first second (headline, caption, badge)."), // [D]
          diegeticText: verbatim("Text that is PART OF the footage in the first second: CCTV timestamp, app interface, packaging, signage."), // [D]
        })
        .describe("The first ~1 second — what decides whether the thumb stops."),
      first3s: z
        .object({
          spoken: verbatim("Words spoken in the first 3 seconds."), // [D]
          spokenEnglish: z.string().nullable().describe("Those words in English; null if nothing is said."), // [D]
          caption: verbatim("Viewer-facing overlay text in the first 3 seconds (not timestamps or app interface)."), // [D]
          captionEnglish: z.string().nullable().describe("That text in English; null if none."), // [D]
          whatHappens: z.string().describe("English, at most 30 words: the events and actions in the first 3 seconds."), // [D]
        })
        .describe("The first 3 seconds — the opening message."),
      patternInterrupts: z
        .array(z.enum(PATTERN_INTERRUPTS))
        .max(4)
        .describe("Unexpected events in the first 2 seconds that break the scroll; empty if none."), // [D]
      interruptAtSec: sec("When the first pattern interrupt happens; null if none."), // [D]
    })
    .describe("Hook anatomy. For an image: the image at a glance."),

  beats: z
    .array(Beat)
    .max(12)
    .describe(
      "Video: the narrative beats in order — units of at least ~1 second that each do one job. Merge rapid cuts, glitch transitions and word-by-word text changes into one beat; the measured cut list is pacing information, not beat boundaries. At most 12 beats. Image: exactly one beat with null times.",
    ),

  textElements: z
    .array(
      z.object({
        atSec: z.number().nullable().describe("When it first appears; null for an image."), // [D]
        text: z.string().describe("The text verbatim, original language and script."), // [D]
        kind: z
          .enum(["headline", "price_or_badge", "spec_callout", "offer_or_terms", "cta", "brand_or_contact", "rating_or_review", "timestamp_or_app_ui", "other"])
          .describe("What the text is."), // [D]
      }),
    )
    .max(20)
    .describe(
      "Every distinct piece of on-screen text that carries information — headlines, price stickers, discount badges, spec callouts, offer terms, calls to action, seller name/phone, ratings, CCTV timestamps, app interface text. List each once. Do NOT list captions that only repeat the speech. (The offer reader cannot see the creative: anything visual it needs must be here.)",
    ),

  textStyle: z
    .object({
      density: z.enum(["none", "light", "medium", "heavy"]).describe("How much of the screen and runtime carries overlaid text."), // [D]
      languages: z
        .array(z.enum(["georgian", "english", "russian", "chinese", "other"]))
        .max(5)
        .describe("Languages of the on-screen text; empty if there is no text."), // [D]
      captionsOfSpeech: z.enum(["none", "full", "partial_keywords", "no_speech"]).describe("Are the spoken words shown as captions?"), // [S] via sound_off_ok
      kineticWordByWord: z.boolean().describe("Does text appear word by word or animate rapidly? (This inflates measured cut counts.)"), // [D]
    })
    .describe("How text is used on screen."),

  audio: z
    .object({
      voiceType: z
        .enum(["none", "human_native_georgian", "human_accented", "tts_synthetic", "mixed", "unknown"])
        .describe("Who/what speaks: a native Georgian human, an accented human, a synthetic text-to-speech voice, several kinds, or nobody."), // [S] v2 check of human_voice
      voiceGender: z.enum(["male", "female", "both", "none", "unknown"]).describe("Gender of the voice(s)."), // [D]
      voiceAge: z.enum(["child", "young_adult", "adult", "older", "none", "unknown"]).describe("Apparent age of the main voice."), // [D]
      voiceEnergy: z.enum(["calm", "neutral", "energetic", "none", "unknown"]).describe("Energy of the main voice."), // [D]
      voiceLanguage: z.enum(["georgian", "russian", "english", "mixed", "none", "other"]).describe("Language of the speech."), // [D]
      speakerOnCamera: z
        .boolean()
        .describe("Is the speaker seen talking on camera (lips moving with the words), rather than an off-screen voice-over?"), // [D]
      firstSpeechSec: sec("When the first word is spoken; null if nothing is said."), // [D]
      transcript: verbatim("All spoken words in order (up to ~250 words)."), // [D] (+ code: words per minute)
      transcriptEnglish: z.string().nullable().describe("The spoken words in English; null if nothing is said."), // [D]
      musicMood: z
        .enum(["none", "upbeat_electronic", "dramatic_tense", "calm_ambient", "emotional", "pop_song_with_lyrics", "georgian_folk_or_local", "other"])
        .describe("Mood of the music; none if there is no music."), // [D]
      musicTempo: z.enum(["none", "slow", "medium", "fast"]).describe("Tempo of the music; none if there is no music."), // [D]
      soundEffects: z.array(z.enum(SOUND_EFFECTS)).max(6).describe("Distinct sound effects heard; empty if none."), // [D]
      notes: z
        .string()
        .nullable()
        .describe("English: anything notable about the sound (music drowns the voice, silence at the start, the camera's own recorded audio); null if nothing."), // [T]
    })
    .describe("Everything heard."),

  people: z
    .object({
      presence: z.enum(["none", "hands_only", "one_person", "several_people"]).describe("How many people appear (hands only counts as hands_only)."), // [D]
      presenterType: z
        .enum([
          "none", "hands_only", "seller_or_owner", "actor_or_model", "customer_testimonial", "installer_technician",
          "news_anchor_or_reporter", "influencer", "people_in_footage_only", "animated_or_avatar", "other",
        ])
        .describe("Who presents the product. people_in_footage_only = people appear only inside recorded camera footage (e.g. an intruder)."), // [D]
      faceInFirst2s: z.boolean().describe("Is a human face clearly visible within the first 2 seconds (or in the image)?"), // [S] face_first_2s
      speaksToCamera: z.boolean().describe("Does someone address the viewer directly, looking into the lens?"), // [D]
      genders: z.enum(["male", "female", "both", "none", "unclear"]).describe("Genders of the people shown."), // [D]
      ageGroups: z.array(z.enum(["child", "young_adult", "adult", "older"])).max(4).describe("Age groups shown; empty if nobody."), // [D]
      lookLocal: z
        .enum(["georgian_local", "foreign", "mixed", "unclear", "no_people"])
        .describe("Judge only from visible cues (speech, setting, signage, plates): do the people appear to be in Georgia?"), // [D]
      description: z.string().nullable().describe("English: who appears and what they do; null if nobody."), // [D]
    })
    .describe("Who appears."),

  setting: z
    .object({
      primary: z.enum(SETTINGS).describe("The main place shown."), // [D]
      others: z.array(z.enum(SETTINGS)).max(4).describe("Other places shown; empty if none."), // [D]
      localCues: z
        .array(z.string())
        .max(5)
        .describe("English: visible cues that it was made in Georgia (Georgian signage, flag or symbols, Georgian number plates, recognisable Georgian places); empty if none."), // [D]
      foreignCues: z
        .array(z.string())
        .max(5)
        .describe("English: visible cues of foreign origin (English/Chinese interface text, foreign plates, foreign brand names, TikTok/Douyin watermarks); empty if none."), // [D]
    })
    .describe("Where it happens."),

  product: z
    .object({
      shown: z.string().describe("English: what device is shown, as specifically as visible (e.g. 'white dual-lens camera with a separate solar panel')."), // [D]
      modelOrBrandVisible: z.string().nullable().describe("A model or brand name visible on the product, box or screen; null if none."), // [D]
      form: z
        .enum(["bullet_fixed", "dome", "ptz_rotating", "dual_lens_ptz", "trail_camera", "mini_hidden", "dash_mirror", "doorbell", "indoor_cube", "multi_camera_kit", "other", "unknown"])
        .describe("Physical form of the camera shown."), // [D]
      solarPanelVisible: z.boolean().describe("Is a solar panel shown?"), // [D]
      simCardShown: z.boolean().describe("Is a SIM card or SIM slot shown?"), // [D]
      firstVisibleSec: sec("When the physical product is first on screen (its recorded footage does not count)."), // [S] median
      firstFootageSec: sec("When footage recorded by such a camera, or its phone-app view, is first shown."), // [D]
      screenShare: z
        .enum(["none", "under_quarter", "quarter_to_half", "over_half"])
        .describe("Share of the runtime in which the product itself, its footage or its app is on screen."), // [D]
    })
    .describe("The product as seen."),

  demonstrations: z
    .array(
      z.object({
        feature: z.enum(DEMO_FEATURES).describe("Which capability is shown working."), // [S] app live view; count = median
        atSec: sec("When it is shown."), // [D]
        how: z.string().describe("English, at most 15 words: exactly what is shown."), // [D][T]
        evidence: z.enum(DEMO_EVIDENCE).describe("How it is shown: real footage from the camera, a phone screen recording, a physical action, an animation, or stock/foreign footage."), // [S] real footage
      }),
    )
    .max(10)
    .describe("Capabilities SHOWN working on screen. A feature that is only said or written is NOT a demonstration; empty if none."),

  proof: z
    .array(
      z.object({
        type: z.enum(PROOF_TYPES).describe("Kind of proof."), // [D]
        atSec: sec("When it appears."), // [D]
        detail: z.string().describe("Verbatim quote or English description, at most 20 words."), // [D]
        form: z.enum(["shown", "stated_only"]).describe("shown = visible evidence (footage, screenshot, document); stated_only = merely claimed ('4.9★', '1000 happy customers')."), // [D]
      }),
    )
    .max(6)
    .describe("Evidence that the product works or that others trust the seller; empty if none."),

  branding: z
    .object({
      sellerFirstSec: sec("When the advertiser's own name or logo first appears or is said."), // [D]
      forms: z
        .array(z.enum(["logo_overlay", "name_in_text", "name_said", "branded_packaging", "end_card", "watermark", "contact_card"]))
        .max(7)
        .describe("How the advertiser's identity appears; empty if it never does."), // [D]
      otherBrands: z
        .array(z.string())
        .max(5)
        .describe("Brands, logos, app names or watermarks visible that are NOT the advertiser, as seen ('WYZE', 'KEPEAK', 'Dahua', 'TikTok watermark'); empty if none."), // [D]
      sourceSignals: z
        .array(
          z.enum([
            "foreign_ui_text", "foreign_packaging_or_manual", "platform_watermark", "other_brand_logo", "low_resolution_reupload",
            "reframed_or_letterboxed", "dub_without_lip_sync", "stock_footage_look", "other",
          ]),
        )
        .max(6)
        .describe("Observable signs that the footage was made by someone else and re-used; empty if none."), // [D] (Jev judges repurposedForeignVideo)
    })
    .describe("Whose identity the creative carries."),

  visualStyle: z
    .object({
      layoutDevices: z
        .array(
          z.enum(["split_screen", "picture_in_picture", "arrows_or_circles", "price_sticker_or_badge", "emoji_graphics", "countdown_timer", "before_after_split", "zoom_highlight", "other"])
        )
        .max(6)
        .describe("Editing/layout devices used; empty if none."), // [T]
      cameraWork: z.enum(["static_tripod", "handheld_phone", "smooth_gimbal", "mixed", "screen_or_graphics", "unknown"]).describe("Dominant filming style."), // [T]
      lighting: z.enum(["bright_clean", "natural_daylight", "dim_or_night", "mixed", "unknown"]).describe("Dominant lighting."), // [T]
      endCard: z.boolean().describe("Does the video end on a designed card (logo, contact, offer)?"), // [T]
      productionNotes: z
        .string()
        .describe("English, concrete observations only: sharpness, stability, editing polish, stock vs original footage, watermarks, resolution."), // [D]
    })
    .describe("Look and production."),

  moments: z
    .object({
      problemSec: sec("When a problem, threat or worry is first shown or said."), // [D]
      offerSec: sec("When a discount, gift or purchase term first appears."), // [D]
      priceSec: sec("When a price is first shown or said."), // [S] median
      ctaSec: sec("When the viewer is first told what to do (order, message, call)."), // [S] median
    })
    .describe("Key moments on the timeline."),

  summary: z.string().describe("Two English sentences: what the viewer sees and hears, in order, and the creative's main persuasion move."), // [D]
});
export type CreativeReading = z.infer<typeof CreativeReading>;

// ─── 1b. Gemini call B — OfferCopyReading (text; image ads also get the image) ───────────

export const OfferCopyReading = z.object({
  product: z
    .object({
      name: z.string().describe("What the ad sells, in English, as specifically as the ad says (e.g. 'solar 4G camera with two lenses + 64GB card kit')."), // [D]
      modelOrBrand: z.string().nullable().describe("Model or brand name stated anywhere; null if none."), // [D]
      connectivity: z
        .enum(["wifi", "sim_4g", "wifi_and_4g", "wired_nvr", "poe", "local_sd_only", "unknown"])
        .describe("How the camera connects, as the ad states or shows."), // [D] (Jev productType is the STATS/segment key)
      power: z
        .enum(["solar_with_battery", "battery_only", "mains_plug", "mains_with_backup_battery", "poe", "car_power", "unknown"])
        .describe("How the camera is powered, as the ad states or shows."), // [D]
      rotates: z.boolean().nullable().describe("true if the ad says or shows pan/tilt rotation; false if it says the camera is fixed; null if not addressed."), // [D]
      lensCount: z.number().nullable().describe("Number of lenses stated or shown; null if not addressed."), // [D]
    })
    .describe("The product as the ad defines it (copy + creative)."),

  offer: z
    .object({
      prices: z
        .array(
          z.object({
            amountGel: z.number().describe("The amount in GEL (lari, ₾)."), // [S] primary price → price index
            item: z.string().describe("English: what this price is for — the camera, a kit, a memory card, delivery, a set of 4 cameras…"), // [D]
            kind: z
              .enum(["current", "old_crossed_out", "monthly_installment", "delivery_fee", "other"])
              .describe("current = the price you pay now; old_crossed_out = the anchor ('was' price)."), // [D]
            where: z.enum(["copy", "headline", "creative", "voice"]).describe("Where the price appears."), // [D]
          }),
        )
        .max(8)
        .describe("Every price in the ad, each tied to what it is for; empty if none."),
      discountPercent: z.number().nullable().describe("Percent off, as stated; null if none."), // [D]
      priceOnRequest: verbatim("A line telling viewers to message, call or comment to learn the price."), // [D] (Jev priceOnRequest is the STATS key)
      included: z.array(z.string()).max(8).describe("English: items stated to be in the box or kit; empty if none stated."), // [D]
      gifts: z.array(z.string()).max(4).describe("English: items or services explicitly given free or 'as a gift'; empty if none."), // [D]
      freeDelivery: z.boolean().nullable().describe("true if free delivery is stated; false if a delivery fee is stated; null if not mentioned."), // [D]
      deliveryTime: z.string().nullable().describe("English: the stated delivery time ('1-3 days'); null if none."), // [D]
      deliveryArea: z.enum(["nationwide", "tbilisi_only", "listed_cities", "not_stated"]).describe("Where delivery is offered."), // [D]
      payment: z
        .array(z.enum(["pay_on_delivery", "inspect_before_paying", "no_prepayment", "prepayment_required", "bank_transfer", "card_online", "installments"]))
        .max(7)
        .describe("Payment terms stated; inspect_before_paying = pay only after checking the item; empty if none."), // [D] (v2 check of cod_or_inspect)
      warrantyMonths: z.number().nullable().describe("Warranty length in months; null if none stated."), // [D]
      warrantyText: verbatim("The warranty or guarantee wording."), // [D]
      returns: verbatim("Return or exchange wording."), // [D]
      installation: z
        .enum(["free_installation", "paid_installation", "easy_diy_emphasized", "not_mentioned"])
        .describe("What the ad says about installation."), // [D]
      urgency: z
        .enum(["none", "deadline_date", "limited_time", "limited_stock", "seasonal", "today_only"])
        .describe("Kind of scarcity or deadline used."), // [D]
      urgencyText: verbatim("The urgency wording."), // [D]
      otherTerms: z.array(z.string()).max(5).describe("English: any other concrete term (trade-in, SIM included, free consultation); empty if none."), // [D]
    })
    .describe("Offer structure."),

  cta: z
    .object({
      text: verbatim("The main instruction to the viewer."), // [D]
      english: z.string().nullable().describe("That instruction in English; null if none."), // [D]
      channels: z
        .array(z.enum(["messenger", "whatsapp", "viber", "phone_call", "website", "comment", "instagram_dm", "store_visit", "other"]))
        .max(9)
        .describe("Channels the viewer is sent to (button type is known separately); empty if none."), // [D]
      phoneShown: z.boolean().describe("Is a phone number given?"), // [D]
      linkShown: z.boolean().describe("Is a website link given?"), // [D]
      keywordToSend: verbatim("A word the viewer is told to write (e.g. 'write PRICE')."), // [D]
      asks: z.number().nullable().describe("How many times, across copy and creative, the viewer is told to act; null if never."), // [D]
      positions: z
        .array(z.enum(["creative_start", "creative_middle", "creative_end", "copy_first_line", "copy_middle", "copy_end", "headline"]))
        .max(7)
        .describe("Where the calls to action appear; empty if none."), // [D]
    })
    .describe("Call to action."),

  claims: z
    .array(
      z.object({
        claim: z.string().describe("English, at most 10 words."), // [D]
        category: z.enum(CLAIM_CATEGORIES).describe("What the claim is about."), // [D]
        source: z.enum(COPY_SOURCES).describe("Where it is made."), // [D]
      }),
    )
    .max(18)
    .describe("Concrete product claims, one per feature (merge duplicates; keep the most specific wording)."),

  specs: z
    .object({
      resolution: z.array(z.string()).max(4).describe("Every resolution stated, verbatim values ('2K', '4K', '2560x1440', '6MP'); empty if none."), // [D]
      batteryMah: z.number().nullable().describe("Battery capacity in mAh; null if not stated."), // [D]
      solarPanelWatts: z.number().nullable().describe("Solar panel power in watts; null if not stated."), // [D]
      sdMaxGb: z.number().nullable().describe("Largest memory card supported, in GB; null if not stated."), // [D]
      cardIncludedGb: z.number().nullable().describe("Size of a memory card included, in GB; null if none is included."), // [D]
      cloudStorage: z.boolean().nullable().describe("true if cloud recording is stated; null if not addressed."), // [D]
      appName: z.string().nullable().describe("Phone app name as stated or shown; null if none."), // [D]
      nightVision: z.enum(["ir_black_white", "color", "dual_light", "stated_unspecified", "not_stated"]).describe("Night vision type as stated."), // [D]
      zoom: z.string().nullable().describe("Zoom as stated ('20x', '5x digital'); null if not stated."), // [D]
      panTilt: z.string().nullable().describe("Rotation range as stated ('355° pan / 90° tilt', '360°'); null if not stated."), // [D]
      autoTracking: z.boolean().nullable().describe("true if the camera is said to follow movement automatically; null if not addressed."), // [D]
      detection: z.array(z.enum(["motion", "pir_heat", "human", "vehicle", "face", "sound", "other"])).max(7).describe("Detection types stated; empty if none."), // [D]
      twoWayAudio: z.boolean().nullable().describe("true if talk-back / two-way audio is stated; null if not addressed."), // [D]
      sirenOrSpotlight: z.boolean().nullable().describe("true if a siren, alarm or spotlight is stated; null if not addressed."), // [D]
      weatherproof: z.string().nullable().describe("Weatherproofing as stated ('IP66', 'waterproof', 'frost resistant'); null if not stated."), // [D]
      rangeMeters: z.number().nullable().describe("Stated night-vision or detection range in meters; null if not stated."), // [D]
      operatingTemp: z.string().nullable().describe("Operating temperature range as stated; null if not stated."), // [D]
      conflicts: z
        .array(z.string())
        .max(4)
        .describe("English: specs that contradict each other across copy, voice and screen ('2K in copy vs 4K in voice-over'); empty if consistent."), // [D] (Jev overclaim)
    })
    .describe("Spec table: only what the ad states; null when not stated."),

  objections: z
    .array(
      z.object({
        objection: z.enum(OBJECTIONS).describe("The buyer doubt this line answers."), // [S] median: distinct objections addressed
        quote: z.string().describe("The sentence that answers it, verbatim, original language."), // [D]
        source: z.enum(COPY_SOURCES).describe("Where it is said."), // [D]
      }),
    )
    .max(10)
    .describe("Lines that pre-empt a buyer's doubt (no Wi-Fi, no power, installation, price, trust/prepayment, warranty, SIM data cost…); empty if none."),

  useCases: z.array(z.enum(USE_CASES)).max(6).describe("Places, people or situations the ad names or shows as uses; empty if none."), // [D]

  copy: z
    .object({
      firstLineEnglish: z.string().nullable().describe("The primary text's first line (what shows before 'See more'), in English; null if there is no text."), // [D]
      outline: z
        .array(z.string())
        .max(8)
        .describe("English: the primary text's blocks in order, 2-6 words each ('product name line', 'problem question', 'feature paragraphs', '-50% promo', 'delivery + pay on delivery', 'link')."), // [D][T]
      addressForm: z
        .enum(["formal_tqven", "informal_shen", "mixed", "impersonal", "no_text"])
        .describe("How the Georgian addresses the viewer: formal თქვენ, informal შენ, both, or no direct address."), // [D]
      languages: z.array(z.enum(["georgian", "english", "russian", "other"])).max(4).describe("Languages used in the primary text; empty if none."), // [D]
      languageIssues: z
        .array(
          z.object({
            quote: z.string().describe("The faulty fragment, verbatim."), // [D]
            issue: z.enum(["misspelling", "calque_or_machine_translation", "russianism", "grammar", "mixed_script", "other"]).describe("Kind of issue."), // [D]
            correction: z.string().nullable().describe("The correct Georgian, if clear; else null."), // [D]
          }),
        )
        .max(6)
        .describe("Observable language errors in the copy, on-screen text or voice (e.g. 'შესაძენათ' for 'შესაძენად'); empty if the Georgian is clean."),
    })
    .describe("Facts about the written copy. Word, emoji, line and hashtag counts are computed in code, not asked."),

  summary: z.string().describe("Two English sentences: what is sold, and how the ad tries to sell it (angle, proof, offer)."), // [D]
});
export type OfferCopyReading = z.infer<typeof OfferCopyReading>;

/** Item 1 as one named schema. Run as two calls (A needs the media; B is text and re-runnable), stored together. */
export const AdReadingV2 = z.object({ creative: CreativeReading, offerCopy: OfferCopyReading });
export type AdReadingV2 = z.infer<typeof AdReadingV2>;

export const CREATIVE_READER_SYSTEM = `You are a meticulous performance-marketing analyst studying Facebook/Instagram ads that run in Georgia (the country).
Write down ONLY what is actually in the creative — never guess or embellish. Use null or an empty list when something is absent.
Watch the whole video AND listen to the audio. Transcribe speech exactly, in the original script (Georgian in Georgian letters).
Beats are narrative units of at least ~1 second, each doing one job. Merge rapid cuts, glitch transitions and word-by-word text into one beat: the measured cut list you are given is pacing information, NOT beat boundaries.
Separate text written FOR the viewer (captions, headlines, badges, prices) from text that is PART OF the footage (CCTV timestamps, app interface, packaging).
"The product" is the physical device. Footage recorded BY a camera is footage, not the product.
Times are seconds from the start, one decimal. Prices are in Georgian lari (GEL, ₾).`;

export const OFFER_READER_SYSTEM = `You read a Facebook/Instagram ad from Georgia: its text, headline and button, plus an analyst's JSON notes on its video or image (and the image itself for image ads).
Write down the offer, the call to action, the claims, the specs and facts about the copy — ONLY what the ad states or shows. Never infer a term that is not written, said or shown; use null or an empty list.
Quote Georgian verbatim in Georgian letters. English fields are short and literal.`;

// ─── Code-computed copy metrics (deterministic, no model) ────────────────────────────────

export type CopyMetrics = {
  words: number;
  lines: number;
  emojis: number;
  /** Lines starting with an emoji, bullet, dash or check mark. */
  bulletLines: number;
  hashtags: number;
  exclamations: number;
  questions: number;
  hasPhone: boolean;
  hasLink: boolean;
  priceMentions: number;
  /** Latin letters / (Latin + Georgian letters): English words mixed into Georgian copy. */
  latinShare: number;
  /** Readability proxy for Georgian: mean words per sentence (sentences split on . ! ? and line breaks). */
  avgSentenceWords: number | null;
  /** The feed shows ~1-2 lines before "See more": how long is the first one? */
  firstLineWords: number;
};

const EMOJI = /\p{Extended_Pictographic}/gu;

export function copyMetrics(body: string | null): CopyMetrics {
  const text = body ?? "";
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const words = text.split(/\s+/).filter(Boolean);
  const sentences = text.split(/[.!?]+|\n+/).map((s) => s.trim()).filter(Boolean);
  const georgian = (text.match(/[Ⴀ-ჿᲐ-Ჿ]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return {
    words: words.length,
    lines: lines.length,
    emojis: (text.match(EMOJI) ?? []).length,
    bulletLines: lines.filter((l) => /^(?:\p{Extended_Pictographic}|[•\-–*✔✓])/u.test(l)).length,
    hashtags: (text.match(/#[\p{L}\p{N}_]+/gu) ?? []).length,
    exclamations: (text.match(/!/g) ?? []).length,
    questions: (text.match(/\?/g) ?? []).length,
    hasPhone: /(?:\+?995[\s-]?)?\b5\d{2}[\s-]?\d{2,3}[\s-]?\d{2,3}\b/.test(text),
    hasLink: /https?:\/\/|www\.|\.ge\b|\.com\b/i.test(text),
    priceMentions: (text.match(/\d+(?:[.,]\d+)?\s*(?:₾|ლარ|gel\b)/gi) ?? []).length,
    latinShare: georgian + latin ? Math.round((latin / (georgian + latin)) * 100) / 100 : 0,
    avgSentenceWords: sentences.length ? Math.round((words.length / sentences.length) * 10) / 10 : null,
    firstLineWords: lines[0]?.split(/\s+/).filter(Boolean).length ?? 0,
  };
}

/**
 * Cut rate with flurries merged: ffmpeg counts a glitch transition or word-by-word text as 4-5 "cuts" 0.1 s
 * apart (competitor winner 1424467836186081: raw 3.0 cuts/10s, merged 1.9). A cut closer than `minGapSec` to
 * the previous one extends the same flurry instead of counting again.
 */
export function mergedCutsPerTenSec(cuts: number[], durationSec: number | null, minGapSec = 0.35): number | null {
  if (!durationSec) return null;
  let merged = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const t of [...cuts].sort((a, b) => a - b)) {
    if (t - last >= minGapSec) merged++;
    last = t;
  }
  return Math.round((merged / durationSec) * 100) / 10;
}

// ─── 2. Jev question set v2 — three themed requests ──────────────────────────────────────

const yes = (question: string, whenTrue: string, whenFalse: string) =>
  ({ type: "noul", instructions: question, criteria: { true: whenTrue, false: whenFalse } }) as const;

export const HOOK_DEVICE = {
  type: "choice",
  instructions: "How does the ad open — what device do its first 1-3 seconds (or the image at a glance) use to grab attention?",
  criteria: {
    caught_on_camera: "Security-camera footage of an incident: an intruder, a theft or break-in, or an alarm/siren going off.",
    problem_scene: "Shows or describes the viewer's problem situation (empty dacha, no Wi-Fi, a worried owner) without incident footage.",
    direct_question: "Asks the viewer a question.",
    bold_claim: "A striking feature, number or promise ('20x zoom', 'works without electricity').",
    price_or_deal: "A price, discount, gift or sale.",
    seller_greeting: "The seller greets or announces ('Hello, due to high demand we have added…').",
    unboxing_reveal: "Hands opening a box or revealing the product.",
    product_hero: "A clean shot of the product itself, with no event and no message.",
    demo_in_action: "The product visibly working (rotating, lighting up, live view on a phone) — not an incident.",
    news_or_viral: "A TV news clip, viral video or social-media clip.",
    testimonial: "A customer speaking, or a review.",
    text_headline: "A text card or poster headline with nothing else happening.",
    other: "None of these.",
  },
} as const;

/** J1 — hook & creative execution. State: format, placements, pacing measurements, headline, first ~600 chars of copy, the creative reading (v2 CreativeReading or v1 hook/timeline/audio/visuals), copy language issues. */
export const JEV_CREATIVE = defineQuestions({
  hookDevice: HOOK_DEVICE,
  thumbStop: {
    type: "score",
    instructions: "Picture the ad's first second in a busy Facebook/Instagram feed with the sound OFF. How likely is it to stop a Georgian homeowner's thumb?",
    criteria: [
      "Blends in: a static or generic picture, nothing to notice",
      "Mild: some motion or colour, but ordinary for the feed",
      "Strong: a surprise, a face, an event or a bold visual that stands out",
      "Irresistible: an unexpected event or image that demands to see what happens next",
    ],
  },
  hookRelevance: {
    type: "score",
    instructions: "How clearly do the first 3 seconds (picture, words and text together) tell a Georgian buyer that this is about THEIR situation and what they get?",
    criteria: [
      "Not at all: neither the product nor a problem is signalled",
      "Vague: the category is clear, but not whose problem it solves",
      "Specific: names or shows a concrete situation or buyer (dacha, no Wi-Fi, parents, shop)",
      "Laser: the exact situation and the promise, together, in the first 3 seconds",
    ],
  },
  patternInterrupt: yes(
    "Does something unexpected happen in the first 2 seconds that breaks the scroll?",
    "A sudden event or jolt: a siren or strobe light, explosion or smoke, an alarm or loud sound, sudden movement, a face suddenly close to the lens, text slamming in.",
    "The opening is calm or predictable: a still product shot, a greeting, a text card, a slow pan.",
  ),
  creativeArchetype: {
    type: "choice",
    instructions: "What kind of creative is this, as a whole?",
    criteria: {
      ugc_review: "Casual phone-filmed video of a buyer or user reviewing or using the product.",
      seller_talking_head: "The seller or owner speaks to the camera, presenting the product.",
      hands_demo_unboxing: "Hands unbox and demonstrate the product on a table while a voice explains.",
      problem_solution: "Shows a problem situation, then the product solving it.",
      caught_on_camera: "Built around security-camera footage of incidents.",
      before_after: "Contrasts before/without with after/with the product.",
      comparison: "Compares with an alternative: an ordinary camera, wired CCTV, a competitor.",
      testimonial_compilation: "Several customers or reviews, one after another.",
      brand_promo_recut: "A manufacturer's polished promo video re-used, with local text or voice added.",
      spec_slideshow: "A slideshow or animation of features and specs with text and music.",
      static_poster: "A single designed image: product, text, badges, price.",
      meme_or_humor: "A joke, meme or entertaining skit.",
      other: "None of these.",
    },
  },
  productInFirst3s: yes(
    "Is the physical camera itself clearly visible within the first 3 seconds (or in the image)?",
    "The device itself is on screen by second 3.",
    "Only footage recorded by a camera, people, text or other things appear in the first 3 seconds; the device comes later or never.",
  ),
  // The next three restate facts Gemini also records. They are asked of Jev so that ONE judge scores every ad,
  // whether it carries a v1 or a v2 reading: re-watched (mostly still-running = winning) ads would otherwise get
  // v2 facts and stopped ads v1 facts, and an extractor difference would masquerade as a winner/loser difference.
  faceInFirst2s: yes(
    "Is a human face clearly visible within the first 2 seconds (or in the image)?",
    "A face is visible early: a presenter, a customer, a news anchor, or a person clearly seen in footage.",
    "No face in the first 2 seconds: only hands, the product, text, or people too small or dark to make out.",
  ),
  showsAppLiveView: yes(
    "Does the creative show the camera's phone app — a live picture, recordings or controls on a phone screen?",
    "A phone screen shows the camera's live picture, recordings or app controls.",
    "No phone-app screen is shown (the app may only be mentioned).",
  ),
  showsCameraFootage: yes(
    "Does the creative show video or photos recorded BY a security camera — its own footage, by day, by night or of an incident?",
    "Camera-recorded footage is shown: a fixed high angle, a timestamp, a night/IR look, or the app's live picture.",
    "Only the device itself, people, graphics or text are shown — nothing the camera recorded.",
  ),
  demoStrength: {
    type: "score",
    instructions: "How convincingly does the creative SHOW the camera doing its job, rather than saying it?",
    criteria: [
      "Not shown: the job is only claimed in words or text, or not at all",
      "Illustrated: animations, graphics or generic stock footage stand in for the product working",
      "Shown: real footage or the phone app shows the product working",
      "Proven: the same product visibly works in a real situation — live view on a phone, night footage, an alarm triggering",
    ],
  },
  soundOffClear: yes(
    "With the sound OFF, would a viewer still understand what is sold and why to buy it?",
    "On-screen text, captions or the visuals alone carry the product, the benefit and the next step.",
    "The key message is only in the voice-over; muted, the viewer sees footage without knowing what or why.",
  ),
  repurposedForeignVideo: yes(
    "Is the creative mostly someone else's footage — a Chinese/AliExpress factory clip or a foreign brand's promo — with Georgian text or voice added on top?",
    "The footage shows foreign interface text, foreign brands or watermarks, foreign packaging, or foreign people and places, while the Georgian parts are only overlays or voice-over.",
    "The footage is filmed by or for the advertiser (own hands, own room, own customers, Georgian places), or it is an original design.",
  ),
  localContext: yes(
    "Does the creative visibly show Georgia — Georgian people speaking, Georgian houses, villages or streets, Georgian signage, number plates or national symbols?",
    "Georgian people, places or symbols are visible.",
    "Nothing Georgian is visible; at most the language of the text or voice is Georgian.",
  ),
  nativeGeorgianQuality: {
    type: "score",
    instructions: "How natural is the Georgian in the copy, on-screen text and voice? Judge from the quoted Georgian and any listed language issues.",
    criteria: [
      "Poor: obviously machine-translated or full of errors",
      "Awkward: understandable, but calques, Russianisms or several misspellings",
      "Good: natural, with a slip or two",
      "Native: fluent, idiomatic and error-free",
    ],
  },
  brandConsistency: {
    type: "score",
    instructions: "How clearly does the ad carry the advertiser's OWN identity?",
    criteria: [
      "Anonymous or someone else's: no seller name, or another brand's logo or interface dominates",
      "Weak: the seller is named only in the text or at the very end",
      "Consistent: the seller's name, logo, face or voice is present through the creative",
    ],
  },
  voiceStyle: AD_QUESTIONS.voiceStyle,
  productionQuality: AD_QUESTIONS.productionQuality,
  pacing: AD_QUESTIONS.pacing,
  musicEnergy: AD_QUESTIONS.musicEnergy,
});
export type CreativeDecisions = Answers<typeof JEV_CREATIVE>;

/** J2 — message & persuasion. State: full copy (≤ 2,500 chars), headline, first-3s hook, spoken words in English, claims, objection lines, use-cases, proof, copy outline. */
export const JEV_MESSAGE = defineQuestions({
  primaryAngle: {
    type: "choice",
    instructions: "What is the main reason to buy that the ad pushes?",
    criteria: {
      theft_protection: "Protect property from theft or break-ins.",
      watch_loved_ones: "Keep an eye on children, elderly parents or pets.",
      remote_property: "Watch a country house, dacha, village house, farm or construction site from afar.",
      autonomy_no_wifi_power: "Works with no Wi-Fi and/or no electricity (SIM card, solar, battery).",
      smart_features: "Smart features: phone app, AI detection, two-way audio, rotation, night vision.",
      price_value: "Low price, discount or value for money.",
      business_security: "Protect a shop, office or business.",
      gift: "A gift idea.",
      evidence_recording: "Record faces, number plates and events as evidence for police or insurance.",
      deterrence: "Scare intruders away: siren, strobe light, voice warning.",
      other: "Some other reason.",
    },
  },
  awarenessStage: {
    type: "choice",
    instructions: "Which reader is the ad written for (Schwartz awareness stage)? Judge from what it leads with.",
    criteria: {
      unaware: "People not thinking about security: entertainment, news or a story comes first and the product arrives late.",
      problem_aware: "Leads with the problem or worry (theft, not knowing what happens at the dacha) before any solution.",
      solution_aware: "Leads with the kind of solution ('a camera that works without Wi-Fi or electricity') for people who know they want one.",
      product_aware: "Leads with this product's features and differentiators, for people comparing cameras.",
      most_aware: "Leads with the deal (price, discount, gift, delivery) for people ready to buy.",
    },
  },
  marketSophistication: {
    type: "score",
    instructions: "At what level of market sophistication (Schwartz) does the ad's main claim operate?",
    criteria: [
      "Simple claim: 'a security camera', 'protect your home'",
      "Bigger claim: more resolution, zoom, battery, features than others",
      "New mechanism: explains HOW it is different (SIM + solar, so no Wi-Fi, no power, no wires)",
      "Improved mechanism: a better version of that mechanism (dual lens, auto-tracking, bigger battery, colour night vision)",
      "Identification: sells an identity, a community or a story more than features",
    ],
  },
  emotionalDriver: {
    type: "choice",
    instructions: "Which emotion does the ad mainly lean on?",
    criteria: {
      fear_threat: "Fear of theft, a break-in or something bad happening.",
      peace_of_mind: "Calm certainty that all is well; sleeping easy.",
      control_visibility: "Being able to see and control everything, from anywhere, any time.",
      care_for_family: "Caring for children, elderly parents or pets.",
      savings: "Saving money, a good deal, not overpaying.",
      pride_novelty: "Owning the latest, smartest gadget; impressing others.",
      curiosity: "Intrigue: wanting to see what happens or how it works.",
      convenience: "Ease: no wires, no technician, simple setup.",
      other: "Some other emotion, or none.",
    },
  },
  copyStructure: {
    type: "choice",
    instructions: "How is the ad's primary text structured?",
    criteria: {
      pas: "Problem → agitate the pain → the product as the solution.",
      aida: "Attention hook → interest (features) → desire (benefits, proof) → action.",
      feature_list: "Mainly a bullet or emoji list of features and specs.",
      story: "A narrative about a person or an event.",
      direct_offer: "Leads with the deal (price, discount, gift), then how to order.",
      announcement: "A seller announcement: new arrival, back in stock, 'we have added'.",
      faq_objections: "Answers questions and doubts one by one.",
      testimonial: "Built on a customer's own words.",
      one_liner: "One or two short lines, no structure.",
      other: "Some other structure, or no text.",
    },
  },
  targetPersona: {
    type: "choice",
    instructions: "Who is the ad mainly speaking to?",
    criteria: {
      dacha_owner: "Owner of a country house or dacha that stands empty much of the time.",
      village_household: "A family living in a village or private house with a yard.",
      farmer_or_livestock: "A farmer, livestock keeper or vineyard/field owner.",
      shop_or_business_owner: "A shop, office or business owner.",
      apartment_family: "A city apartment household.",
      parents_of_young_kids: "Parents watching young children or a nanny.",
      adult_children_of_elderly: "Adults looking after elderly parents who live elsewhere.",
      car_owner: "A car owner.",
      builder_or_site_owner: "Someone building a house or running a construction site.",
      general_homeowner: "Any homeowner, not a specific situation.",
      tech_enthusiast: "Gadget lovers attracted by specs and features.",
      unclear: "Cannot tell.",
    },
  },
  primaryUseCase: {
    type: "choice",
    instructions: "Which single use case does the ad focus on most?",
    criteria: {
      dacha_country_house: "An unattended country house or dacha.",
      village_or_private_house: "A village or private house with a yard, gate or garden.",
      city_apartment: "A city apartment, door or staircase.",
      farm_or_field: "A farm, livestock, vineyard or field.",
      construction_site: "A construction site or building materials.",
      shop_or_business: "A shop, office, warehouse or business.",
      car: "A car: parking, driving, the garage.",
      family_care: "Children, elderly parents or pets.",
      travel_absence: "Being away: vacation, working abroad, long trips.",
      generic: "No particular use; 'anywhere'.",
    },
  },
  audienceClarity: {
    type: "score",
    instructions: "Could a viewer tell within 3 seconds whether this ad is for them?",
    criteria: [
      "No: generic, for anyone",
      "Somewhat: the product category is clear, but not the buyer",
      "Yes: a clear situation or type of buyer",
      "Unmistakable: names the exact buyer situation",
    ],
  },
  proofStrength: {
    type: "score",
    instructions: "How strongly does the ad prove its claims and the seller's trustworthiness?",
    criteria: [
      "None: claims only",
      "Self-asserted: specs, superlatives, 'best quality', unverifiable ratings",
      "Specific: concrete numbers, real footage, a visible real seller, an address or warranty terms",
      "Third-party: real customers, reviews, recognisable testimonials or independent evidence",
    ],
  },
  objectionHandling: {
    type: "score",
    instructions: "How well does the ad pre-empt the buyer's main doubts — no Wi-Fi or power, installation, price, trust and prepayment, warranty, SIM data cost?",
    criteria: [
      "Ignores doubts",
      "Mentions one doubt in passing",
      "Answers two or three doubts concretely",
      "Systematically removes the main doubts with specifics",
    ],
  },
  overclaim: yes(
    "Does the ad make implausible or contradictory claims?",
    "Implausible or contradictory: different resolutions in different places, 4K + 20x optical zoom + months of battery at a budget price, '100% protection', 'works forever without charging'.",
    "Claims are consistent and plausible.",
  ),
  socialProof: AD_QUESTIONS.socialProof,
  authority: yes(
    "Does the ad use expert, official or technical authority?",
    "Certificates or standards, an installer or engineer vouching, 'official distributor', years in business, press coverage.",
    "No authority is invoked.",
  ),
  reciprocity: yes(
    "Does the ad give something first or for free?",
    "A gift, free installation, a free consultation or site check, useful advice, or free delivery framed as a gift.",
    "Nothing is given for free.",
  ),
  commitment: yes(
    "Does the ad ask for a small first step or a self-identifying yes?",
    "A small step or self-identification: 'Do you have a dacha?', 'write + for details', 'reserve now, pay later'.",
    "It asks only for the purchase, or nothing.",
  ),
  liking: yes(
    "Does the ad build warmth or similarity with the viewer?",
    "A friendly real person, humour, compliments, 'people like you', a relatable everyday moment.",
    "Impersonal or purely informational.",
  ),
  unity: yes(
    "Does the ad appeal to a shared identity?",
    "'We Georgians', national symbols (e.g. a Georgian flag or 'I AM GEORGIA' cloth), 'our village', local pride.",
    "No shared-identity appeal.",
  ),
  specsList: AD_QUESTIONS.specsList,
  appControl: AD_QUESTIONS.appControl,
  nightVision: AD_QUESTIONS.nightVision,
  noWifiNeeded: yes(
    "Does the ad say the camera works WITHOUT Wi-Fi (on a SIM card / 4G mobile data)?",
    "It says no Wi-Fi is needed, or that it works on a SIM card or mobile internet.",
    "Not stated, or it needs Wi-Fi.",
  ),
  noPowerNeeded: yes(
    "Does the ad say the camera works WITHOUT mains electricity (solar panel and/or battery)?",
    "It says no electricity, sockets or cables are needed, or that it runs on solar/battery.",
    "Not stated, or it needs mains power.",
  ),
  tone: AD_QUESTIONS.tone,
});
export type MessageDecisions = Answers<typeof JEV_MESSAGE>;

export const PRODUCT_TYPE_V2 = {
  type: "choice",
  instructions: "Which product does the ad mainly sell?",
  criteria: {
    solar_4g: "Solar-panel camera that works over a 4G SIM card: no Wi-Fi and no mains power needed.",
    solar_wifi: "Solar-panel / battery camera that still needs Wi-Fi.",
    sim_4g: "4G / SIM-card camera without a solar panel.",
    wifi_outdoor: "Outdoor Wi-Fi camera (fixed or rotating) on mains power.",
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

/** J3 — offer & conversion. State: offer, CTA, product, specs, price/offer text elements, copy (≤ 1,500 chars), headline, button, link, and `marketContext` = code-computed typical prices for this product type ({ medianGel, minGel, maxGel, n }). */
export const JEV_OFFER = defineQuestions({
  relevant: AD_QUESTIONS.relevant,
  productType: PRODUCT_TYPE_V2,
  showsPrice: AD_QUESTIONS.showsPrice,
  priceOnRequest: yes(
    "Does the ad withhold the price and tell people to message, call or comment to get it?",
    "No price is given AND viewers are told to write, call or comment for the price or details.",
    "A price is given, or the ad simply does not mention price at all.",
  ),
  showsDiscount: AD_QUESTIONS.showsDiscount,
  freeDelivery: AD_QUESTIONS.freeDelivery,
  payOnDelivery: AD_QUESTIONS.payOnDelivery,
  warranty: AD_QUESTIONS.warranty,
  giftOrBundle: AD_QUESTIONS.giftOrBundle,
  installments: AD_QUESTIONS.installments,
  urgency: AD_QUESTIONS.urgency,
  messageCta: AD_QUESTIONS.messageCta,
  conversionChannel: {
    type: "choice",
    instructions: "Where does the ad send people to buy? Use the button type, links and instructions together.",
    criteria: {
      messenger: "A Facebook/Instagram message: 'write to us', a Send Message button.",
      whatsapp_or_viber: "WhatsApp or Viber.",
      phone_call: "A phone call.",
      website_or_landing: "A website or landing page (Shop Now / Learn More link, an order form).",
      comments: "Commenting under the post.",
      store_visit: "Visiting a physical store.",
      mixed_unclear: "Several equally, or unclear.",
    },
  },
  offerClarity: AD_QUESTIONS.offerClarity,
  offerStrength: {
    type: "score",
    instructions: "How compelling is the OFFER itself (not the product)?",
    criteria: [
      "No offer: product only, no price or terms",
      "Plain: a price or a single term",
      "Sweetened: a price plus one or two extras (discount, gift, free delivery, pay on delivery)",
      "Stacked: anchor price + discount + gift + free delivery + pay on delivery or warranty + a reason to act now",
    ],
  },
  trustSignals: {
    type: "score",
    instructions: "How much does the ad reduce the fear of being cheated when ordering online?",
    criteria: [
      "Nothing: anonymous, no terms",
      "Weak: only a phone number or a page name",
      "Solid: several of pay on delivery, warranty, a real address, a real person",
      "Strong: inspect-before-paying or pay on delivery, plus warranty, a real identity and proof from real buyers",
    ],
  },
  ctaClarity: {
    type: "score",
    instructions: "How clear is the next step?",
    criteria: [
      "None: no next step",
      "Vague: 'contact us', or several competing options",
      "Clear: one action on one channel",
      "Frictionless: one action, one channel, and exactly what to write or what happens next",
    ],
  },
  pricePositioning: {
    type: "choice",
    instructions: "Relative to `marketContext` (typical prices for this product type) and to how the ad frames its price, how is it positioned?",
    criteria: {
      budget_deal: "Cheaper than typical, or framed as a bargain / big discount.",
      value_for_money: "Around the typical price, framed as a lot for the money.",
      premium_quality: "Above the typical price, or framed on quality and brand rather than price.",
      no_price_signal: "No price and no value framing.",
    },
  },
});
export type OfferDecisions = Answers<typeof JEV_OFFER>;

/** Asked about OUR drafts, remakes and playbook lines only. State: { productFacts: OfferFacts, ad: {...} }. */
export const JEV_TRUTH = defineQuestions({
  unsupportedClaim: yes(
    "Does the ad promise anything that `productFacts` does not support (a feature, included item, gift, warranty, delivery or payment term, or a different price)?",
    "It promises at least one thing that productFacts does not state.",
    "Every promise is backed by productFacts.",
  ),
  borrowsOtherProduct: yes(
    "Does the ad claim a feature that `productFacts.notTrue` says belongs to a different product (e.g. 360° rotation on a fixed camera)?",
    "It claims at least one of those features.",
    "It claims none of them.",
  ),
  unconfirmedTerm: yes(
    "Does the ad rely on a term listed in `productFacts.needsOwnerConfirmation` (e.g. pay on delivery outside Tbilisi)?",
    "Yes, it promises at least one unconfirmed term.",
    "No unconfirmed term is promised.",
  ),
});

/** Stored per ad. `creative`/`offerCopy` are null for v1-era ads whose media can no longer be fetched (Jev v2 is re-run over their v1 reading). */
export type StoredAdAnalysisV2 = {
  schemaVersion: 2;
  creative: CreativeReading | null;
  offerCopy: OfferCopyReading | null;
  v1Reading: AdReading | null;
  copyMetrics: CopyMetrics;
  decisions: { creative: CreativeDecisions; message: MessageDecisions; offer: OfferDecisions };
  models: { vision: string | null; reader: string | null; decisions: string };
  sawMedia: "video" | "image" | "text";
  costUsd: number | null;
};

// ─── 3. STATS feature set — the short, robust yes/no list ───────────────────────────────

/**
 * Every feature is computed the SAME way on every ad in a comparison, so a difference is never an extractor
 * artefact. Judgements come only from Jev v2 (re-run over v1 readings too); format facts come only from measured
 * pixels and seconds (ffmpeg, the stored thumbnail) — never from a model's reading, whose version correlates with
 * tier (running ads get re-watched with v2, stopped ones keep v1). Features that only make sense for video, or
 * need ffmpeg, are OMITTED (not false) where they cannot be measured; computeStats then applies the coverage rule
 * (compare a feature only when ≥ 80% of both groups have it).
 */
export const STATS_FEATURES = {
  hook_caught_on_camera: { label: "hook: security-camera incident footage", scope: "all" },
  hook_problem_or_question: { label: "hook: the viewer's problem or a question", scope: "all" },
  hook_seller_or_unboxing: { label: "hook: seller greeting / unboxing", scope: "all" },
  thumb_stop_high: { label: "thumb-stop strong (sound off, first second)", scope: "all" },
  product_by_3s: { label: "physical product visible by 3s", scope: "all" },
  face_first_2s: { label: "human face in the first 2s", scope: "all" },
  shows_app_live_view: { label: "shows the phone app live view", scope: "all" },
  shows_real_footage: { label: "shows the camera's own recorded footage", scope: "all" },
  autonomy_message: { label: "says: no Wi-Fi and/or no electricity needed", scope: "all" },
  fear_driver: { label: "leans on fear of theft / break-in", scope: "all" },
  price_shown: { label: "price stated", scope: "all" },
  price_on_request: { label: "price withheld: 'write to us for the price'", scope: "all" },
  discount_anchor: { label: "discount / crossed-out price", scope: "all" },
  gift_or_bundle: { label: "gift or bundled extra", scope: "all" },
  cod_or_inspect: { label: "pay on delivery / inspect before paying", scope: "all" },
  messenger_channel: { label: "sends people to Messenger", scope: "all" },
  human_voice: { label: "human voice (not TTS, not silent)", scope: "video" },
  repurposed_foreign: { label: "re-used foreign/Chinese footage", scope: "all" },
  vertical: { label: "vertical 9:16 or 4:5", scope: "all (measured)" },
  long_video_gt_30s: { label: "video longer than 30s", scope: "video" },
  sound_off_ok: { label: "understandable with sound off", scope: "video" },
  fast_pacing: { label: "≥ 3 merged cuts per 10s", scope: "video+ffmpeg" },
} as const;
export type StatsFeatureKey = keyof typeof STATS_FEATURES;

export type StatsSource = {
  displayFormat: string | null;
  ctaType: string | null;
  measurements: { aspect: string | null; durationSec: number | null; cuts: number[] } | null;
  /** Aspect of the stored `thumb` ("9:16", "4:5", "1:1", "16:9"…): sharp metadata + media.ts reduceAspect. makeThumb
   * resizes with fit: "inside", so the aspect is preserved, and every analysed ad (v1 era included) has a thumb. */
  thumbAspect: string | null;
  v2: AdReadingV2 | null;
  v1: AdReading | null;
  jev: { creative: CreativeDecisions; message: MessageDecisions; offer: OfferDecisions };
};

const HUMAN_VOICES: string[] = ["calm_trustworthy", "energetic_salesy", "personal_story"];

/** The STATS vector of one ad. Missing key = not measurable for this ad (never "false"). */
export function statsFeaturesV2(ad: StatsSource): Partial<Record<StatsFeatureKey, boolean>> {
  const f: Partial<Record<StatsFeatureKey, boolean>> = {};
  const { creative: c, message: m, offer: o } = ad.jev;
  const isVideo = ad.displayFormat === "VIDEO";
  const hook = c.hookDevice.choice;

  f.hook_caught_on_camera = hook === "caught_on_camera";
  f.hook_problem_or_question = hook === "problem_scene" || hook === "direct_question";
  f.hook_seller_or_unboxing = hook === "seller_greeting" || hook === "unboxing_reveal";
  f.thumb_stop_high = c.thumbStop.score >= 2;
  f.product_by_3s = c.productInFirst3s.noul >= 0.5;
  // Jev, not Gemini's field: one judge for v1- and v2-read ads alike (Gemini's facts stay as a QA cross-check).
  f.face_first_2s = c.faceInFirst2s.noul >= 0.5;
  f.shows_app_live_view = c.showsAppLiveView.noul >= 0.5;
  f.shows_real_footage = c.showsCameraFootage.noul >= 0.5;

  f.autonomy_message = m.noWifiNeeded.noul >= 0.5 || m.noPowerNeeded.noul >= 0.5;
  f.fear_driver = m.emotionalDriver.choice === "fear_threat";
  f.price_shown = o.showsPrice.noul >= 0.5;
  f.price_on_request = o.priceOnRequest.noul >= 0.5;
  f.discount_anchor = o.showsDiscount.noul >= 0.5;
  f.gift_or_bundle = o.giftOrBundle.noul >= 0.5;
  f.cod_or_inspect = o.payOnDelivery.noul >= 0.5;
  f.messenger_channel = o.conversionChannel.choice === "messenger" || ad.ctaType === "MESSAGE_PAGE";
  f.repurposed_foreign = c.repurposedForeignVideo.noul >= 0.5;

  // Measured pixels only (ffmpeg for video, else the stored thumbnail) — never a model-read orientation.
  const aspect = ad.measurements?.aspect ?? ad.thumbAspect;
  if (aspect) f.vertical = aspect === "9:16" || aspect === "4:5";

  if (isVideo) {
    f.human_voice = HUMAN_VOICES.includes(c.voiceStyle.choice);
    // ffmpeg first; the model-read length is the same simple fact in v1 and v2 and only fills gaps.
    const duration = ad.measurements?.durationSec ?? ad.v2?.creative.format.durationSec ?? ad.v1?.timing.durationSec ?? null;
    if (duration !== null) f.long_video_gt_30s = duration > 30;
    f.sound_off_ok = c.soundOffClear.noul >= 0.5;
    const rate = ad.measurements ? mergedCutsPerTenSec(ad.measurements.cuts, ad.measurements.durationSec) : null;
    if (rate !== null) f.fast_pacing = rate >= 3;
  }
  return f;
}

// ─── Shared pieces for the writer outputs (items 4-6) ────────────────────────────────────

export const FACT_SOURCES = ["product_description", "catalog_price", "offer_bundle", "own_ad_claim", "owner_confirmed"] as const;
export const CTA_BUTTONS = ["SEND_MESSAGE", "SHOP_NOW", "ORDER_NOW", "LEARN_MORE", "CALL_NOW"] as const;
export const ASPECTS = ["9:16", "4:5", "1:1", "16:9"] as const;
const STRENGTH = ["strong", "moderate", "weak", "anecdotal"] as const;

/**
 * INPUT to teardown / pre-flight / playbook prompts (not a model output): what TNLU may truthfully say.
 * Built by code from the product rows, bundle offers, own-ad claims Jev matched to this product (ideas.ts), and
 * owner confirmations. Anything not confirmed is listed in `needsOwnerConfirmation` and must not be promised.
 */
export const OfferFacts = z.object({
  sku: z.string().describe("Product SKU."),
  name: z.string().describe("English product name."),
  nameKa: z.string().nullable().describe("Georgian product name."),
  priceGel: z.number().describe("Current sale price in GEL, from the production catalog."),
  priceSource: z.enum(["prod_db", "local_db", "owner"]).describe("Where the price came from (local and prod can differ: 250 vs 249)."),
  freeDelivery: z.boolean().nullable().describe("Free delivery on this product; null if unknown."),
  offers: z
    .array(
      z.object({
        name: z.string().describe("Offer (bundle) name."),
        priceGel: z.number().describe("Offer price in GEL."),
        contains: z.array(z.string()).max(8).describe("What the offer contains ('1× solar-4g', '1× 64GB card')."),
        freeDelivery: z.boolean().nullable().describe("Free delivery on this offer; null if unknown."),
      }),
    )
    .max(6)
    .describe("Live offers that contain this product; empty if none."),
  facts: z
    .array(z.object({ fact: z.string().describe("A claim we may make."), source: z.enum(FACT_SOURCES).describe("Where it is established.") }))
    .max(30)
    .describe("Claims TNLU may make about this product."),
  notTrue: z
    .array(z.string())
    .max(10)
    .describe("Features we must NOT claim because they belong to a sibling product (e.g. '360° rotation — that is solar-4g-ptz, not solar-4g')."),
  payOnDelivery: z.enum(["yes_nationwide", "tbilisi_only", "no", "unconfirmed"]).describe("Whether customers can pay the courier on delivery."),
  warrantyMonths: z.number().nullable().describe("Confirmed warranty in months; null if none or unconfirmed."),
  installation: z.enum(["free", "paid", "diy_only", "unconfirmed"]).describe("Installation service status."),
  needsOwnerConfirmation: z
    .array(z.string())
    .max(8)
    .describe("Terms that must not be promised until the owner confirms them (e.g. 'pay on delivery outside Tbilisi via Westore')."),
});
export type OfferFacts = z.infer<typeof OfferFacts>;

export const ScriptBeat = z.object({
  startSec: z.number().describe("Beat start in seconds."),
  endSec: z.number().describe("Beat end in seconds."),
  purpose: z.enum(BEAT_PURPOSES).describe("The beat's job in the sales story."),
  visual: z.string().describe("English: the shot to film or show, concrete enough to shoot."),
  onScreenTextKa: z.string().nullable().describe("Georgian overlay text, at most ~7 words; null if none."),
  voKa: z.string().nullable().describe("Georgian voice-over line, natural spoken Georgian; null if silent."),
  voEn: z.string().nullable().describe("The same line in English, for the owner; null if silent."),
  audio: z.string().nullable().describe("Music or sound-effect cue ('siren SFX', 'music drops'); null if none."),
  asset: z.string().nullable().describe("Footage needed and whether we have it ('own night footage from solar-4g — to film'); null if trivial."),
});

const ClaimUsed = z.object({
  claim: z.string().describe("The claim as used in the ad, in English."),
  source: z.enum(FACT_SOURCES).describe("Which OfferFacts entry backs it."),
  needsConfirmation: z.boolean().describe("true if it relies on a needsOwnerConfirmation term (then it must not ship yet)."),
});

// ─── 4. Teardown — the Pro reader (TEARDOWN_MODEL), winners and top own ads only ──────────

export const Teardown = z.object({
  creativeDna: z
    .string()
    .describe("One line, the ad's formula: e.g. 'CCTV incident + siren (0-3s) → problem line → hands demo → spec stack → -50% + pay on delivery'."),
  verdict: z.string().describe("Two English sentences: why this ad wins, in mechanism terms, citing its tier evidence."),
  mechanisms: z
    .array(
      z.object({
        mechanism: z.string().describe("English: what it does and why that works ('pattern interrupt: incident footage with a siren flash')."),
        lever: z.enum(["attention", "relevance", "desire", "proof", "trust", "offer", "urgency", "ease", "identity", "other"]).describe("Which lever it pulls."),
        evidence: z.string().describe("Beat times and verbatim quotes from the reading that show it."),
        confidence: z.enum(["low", "medium", "high"]).describe("How sure: high only when the reading shows it unambiguously."),
      }),
    )
    .max(6)
    .describe("3-6 mechanisms, most important first."),
  beats: z
    .array(
      z.object({
        startSec: z.number().nullable().describe("Beat start; null for an image."),
        endSec: z.number().nullable().describe("Beat end; null for an image."),
        purpose: z.enum(BEAT_PURPOSES).describe("The beat's job."),
        whatHappens: z.string().describe("English: what is seen and heard."),
        whyItWorks: z.string().describe("English: the persuasion job it does, or why it is filler."),
        weakness: z.string().nullable().describe("English: what is weak or risky here; null if nothing."),
        action: z.enum(["steal", "adapt", "skip"]).describe("What TNLU should do with this beat."),
      }),
    )
    .max(12)
    .describe("The reading's beats, annotated in order."),
  hook: z
    .object({
      first1s: z.string().describe("What the first second does to a muted scroller."),
      first3s: z.string().describe("What the first 3 seconds promise, and to whom."),
      whyItStops: z.string().describe("Why the thumb stops (or does not)."),
      whoItQualifies: z.string().describe("Who self-selects in, and who is filtered out."),
    })
    .describe("Hook analysis."),
  offer: z
    .object({
      stack: z.array(z.string()).max(8).describe("The offer elements in the order presented."),
      riskReversal: z.string().nullable().describe("How the ad removes the risk of buying (pay on delivery, inspect first, warranty); null if it does not."),
      gaps: z.array(z.string()).max(4).describe("What the offer leaves unanswered (price hidden, no warranty, prepayment…)."),
    })
    .describe("Offer analysis."),
  steal: z
    .array(
      z.object({
        pattern: z.string().describe("The transferable pattern, stated generically."),
        howForTnlu: z.string().describe("How TNLU applies it to its own product and offer."),
        assetsNeeded: z.array(z.string()).max(4).describe("Footage or material needed ('our own night footage', 'a customer's yard')."),
      }),
    )
    .max(6)
    .describe("What to steal."),
  improve: z.array(z.string()).max(6).describe("What TNLU's version should do better than this ad."),
  truthCheck: z
    .array(
      z.object({
        theirClaim: z.string().describe("A claim or term the competitor uses."),
        weCan: z.enum(["yes", "partly", "no", "needs_owner_confirmation"]).describe("Can TNLU make it truthfully, per OfferFacts?"),
        ourVersion: z.string().nullable().describe("The truthful TNLU version; null if we cannot say it."),
        source: z.enum([...FACT_SOURCES, "none"]).describe("The OfferFacts source that backs our version; none if we cannot say it."),
      }),
    )
    .max(10)
    .describe("Every competitor claim the remake might borrow, checked against OfferFacts."),
  remake: z
    .object({
      title: z.string().describe("Short English label."),
      productSku: z.string().describe("Our product it is for."),
      lengthSec: z.number().describe("Planned length in seconds."),
      aspect: z.enum(ASPECTS).describe("Frame shape."),
      archetype: z.string().describe("Creative archetype (a JEV_CREATIVE creativeArchetype key)."),
      hookDevice: z.string().describe("Hook device (a HOOK_DEVICE key)."),
      beats: z.array(ScriptBeat).max(10).describe("The script, scene by scene."),
      primaryTextKa: z.string().describe("Georgian primary text, ready to paste."),
      headlineKa: z.string().describe("Georgian headline, at most ~40 characters."),
      cta: z.enum(CTA_BUTTONS).describe("Button."),
      offerUsed: z.string().nullable().describe("The OfferFacts offer name or 'product alone'; null if the ad shows no offer."),
      claimsUsed: z.array(ClaimUsed).max(12).describe("Every claim the remake makes, with its fact source."),
      productionNotes: z.string().describe("English: how to shoot it cheaply and truthfully."),
    })
    .describe("How TNLU would remake it — only claims backed by OfferFacts, never a feature listed in notTrue."),
  risks: z.array(z.string()).max(5).describe("Policy, trust or brand risks (fear-mongering, unverifiable ratings, another brand's footage or trademark)."),
});
export type Teardown = z.infer<typeof Teardown>;

// ─── 5. Pre-flight scorecard — our draft vs the winning profile ─────────────────────────

/**
 * Code fills statuses, k/n, similarity and the cost range; Gemini Pro fills the wording (headline, `ours`, fixes).
 * After generation code overwrites every numeric field by `statKey`, recomputes `scorePct` and decides `verdict`.
 */
export const PreflightReport = z.object({
  verdict: z.enum(["ready", "fix_first", "blocked"]).describe("blocked = a truth or policy problem; fix_first = a p1 miss; else ready."),
  headline: z.string().describe("One sentence: the single most important change, or why it is ready."),
  scorePct: z.number().describe("Weighted share of checks matched (computed by code; copy the given value)."),
  checks: z
    .array(
      z.object({
        statKey: z.string().describe("The STATS feature key or rule id this check is about."),
        category: z.enum(["hook", "demo", "message", "offer", "trust", "format", "language", "truth", "policy", "other"]).describe("Area."),
        status: z.enum(["match", "miss", "risk", "neutral", "not_applicable"]).describe("How the draft compares with the winning profile."),
        ours: z.string().describe("What the draft does, concretely."),
        winnersK: z.number().nullable().describe("Winners with the feature (code-filled)."),
        winnersN: z.number().nullable().describe("Winners measured (code-filled)."),
        othersK: z.number().nullable().describe("Comparison ads with the feature (code-filled)."),
        othersN: z.number().nullable().describe("Comparison ads measured (code-filled)."),
        ownEvidence: z.string().nullable().describe("What our own ads show for this feature ('with it: median cost index 0.8, n=6 families'); null if none."),
        evidenceGrade: z.enum([...STRENGTH, "rule"]).describe("Data strength (code-capped), or rule = a hard rule / best practice, not data."),
        fix: z.string().nullable().describe("The concrete edit that would turn a miss into a match; null if matched."),
        priority: z.enum(["p1", "p2", "p3"]).describe("p1 = fix before spending."),
      }),
    )
    .max(25)
    .describe("One row per STATS feature with evidence, plus rule checks."),
  truthIssues: z
    .array(
      z.object({
        quote: z.string().describe("The draft's words, verbatim."),
        problem: z.string().describe("What OfferFacts contradicts or does not support."),
        fix: z.string().describe("Truthful replacement, in Georgian."),
      }),
    )
    .max(8)
    .describe("Claims not backed by OfferFacts; any entry forces verdict = blocked."),
  languageFixes: z
    .array(
      z.object({
        original: z.string().describe("Faulty Georgian, verbatim."),
        corrected: z.string().describe("Corrected Georgian."),
        why: z.string().describe("English: the error."),
      }),
    )
    .max(8)
    .describe("Spelling, calque and grammar fixes."),
  nearestWinners: z
    .array(
      z.object({
        adArchiveId: z.string().describe("A winning ad (competitor or own)."),
        similarityPct: z.number().describe("Feature-vector similarity (code-filled)."),
        shared: z.array(z.string()).max(6).describe("Features the draft shares with it."),
        differs: z.array(z.string()).max(6).describe("Features where the draft differs."),
      }),
    )
    .max(3)
    .describe("Closest winners by STATS vector, same product family first."),
  comparableOwnAds: z
    .object({
      n: z.number().describe("Own ads (creative families) in the comparison (code-filled)."),
      costPerConversationRange: z.string().nullable().describe("Empirical range of their cost per conversation, e.g. '0.19–0.55 USD' (code-filled); null if n = 0."),
      costIndexMedian: z.number().nullable().describe("Their median period-adjusted cost index (1.0 = typical for its time; code-filled)."),
      note: z.string().describe("English: what this range does and does not mean — an empirical range from similar past ads, not a prediction."),
    })
    .describe("What similar own ads actually cost."),
  topFixes: z
    .array(
      z.object({
        change: z.string().describe("English: the change."),
        beforeKa: z.string().nullable().describe("Current Georgian line, if a text change."),
        afterKa: z.string().nullable().describe("Proposed Georgian line, if a text change."),
        statKey: z.string().nullable().describe("The feature it moves, if any."),
        expectedEffect: z.string().describe("English: why it should help, citing evidence grade."),
      }),
    )
    .max(5)
    .describe("The 3-5 highest-value edits, in order."),
  testNext: z.string().describe("The single variable most worth an A/B test on this draft, and why."),
});
export type PreflightReport = z.infer<typeof PreflightReport>;

// ─── 6. Advisor playbook — "what ad should I make for product X?" ────────────────────────

export const Playbook = z.object({
  productSku: z.string().describe("The product the playbook is for."),
  summary: z.string().describe("Three sentences: the ad to make, why, and the one thing to test first."),
  market: z
    .object({
      competitorAdsSeen: z.number().describe("Relevant competitor ads for this product family (code-filled)."),
      priceMinGel: z.number().nullable().describe("Lowest competitor price seen (code-filled)."),
      priceMedianGel: z.number().nullable().describe("Median competitor price (code-filled)."),
      priceMaxGel: z.number().nullable().describe("Highest competitor price seen (code-filled)."),
      pricedAdsN: z.number().describe("How many competitor ads showed a price (code-filled)."),
      commonPatterns: z.array(z.string()).max(6).describe("What most competitors do (hooks, offers, formats)."),
      whiteSpace: z.array(z.string()).max(5).describe("Angles, proofs or offers competitors under-use that TNLU can own truthfully."),
    })
    .describe("Market snapshot for this product family."),
  evidence: z
    .array(
      z.object({
        statKey: z.string().nullable().describe("STATS feature key, so code can overwrite the numbers; null for teardown or customer-objection evidence."),
        finding: z.string().describe("English: the finding."),
        source: z.enum(["competitors", "own_ads", "both", "teardown", "customer_objections"]).describe("Where it comes from."),
        winnersK: z.number().nullable().describe("Winners with the feature (code-filled)."),
        winnersN: z.number().nullable().describe("Winners measured (code-filled)."),
        othersK: z.number().nullable().describe("Comparison ads with the feature (code-filled)."),
        othersN: z.number().nullable().describe("Comparison ads measured (code-filled)."),
        distinctSources: z.number().nullable().describe("Distinct advertisers (competitors) or creative families (own) behind the winners' count (code-filled)."),
        strength: z.enum(STRENGTH).describe("Code-capped strength."),
        exampleAdIds: z.array(z.string()).max(4).describe("adArchiveIds that illustrate it."),
      }),
    )
    .max(8)
    .describe("The evidence the recommendation rests on, strongest first."),
  strategy: z
    .object({
      awarenessStage: z.enum(["unaware", "problem_aware", "solution_aware", "product_aware", "most_aware"]).describe("Who to write for."),
      primaryAngle: z.string().describe("The main reason to buy (a JEV_MESSAGE primaryAngle key)."),
      emotionalDriver: z.string().describe("The emotion to lean on (a JEV_MESSAGE emotionalDriver key)."),
      persona: z.string().describe("The buyer (a JEV_MESSAGE targetPersona key)."),
      useCase: z.string().describe("The situation (a JEV_MESSAGE primaryUseCase key)."),
      positioning: z.string().describe("English: one line on how we position against competitors."),
      why: z.string().describe("English: why this strategy, citing the evidence rows."),
    })
    .describe("The strategy."),
  hooks: z
    .array(
      z.object({
        device: z.string().describe("A HOOK_DEVICE key."),
        firstSecondVisual: z.string().describe("English: what the first second shows (sound off)."),
        lineKa: z.string().describe("The Georgian opening line (spoken and/or on screen)."),
        lineEn: z.string().describe("The same line in English."),
        onScreenTextKa: z.string().nullable().describe("Georgian overlay for the first 3 seconds; null if none."),
        why: z.string().describe("English: why it should stop and qualify our buyer."),
        basedOnAdIds: z.array(z.string()).max(4).describe("Ads it borrows the pattern from."),
      }),
    )
    .max(5)
    .describe("3-5 distinct hook options (code later ranks them with JEV_CREATIVE thumbStop/hookRelevance)."),
  scripts: z
    .array(
      z.object({
        name: z.string().describe("Short English label."),
        lengthSec: z.number().describe("Planned length."),
        aspect: z.enum(ASPECTS).describe("Frame shape."),
        archetype: z.string().describe("A creativeArchetype key."),
        beats: z.array(ScriptBeat).max(10).describe("Scene by scene, with Georgian voice-over."),
        primaryTextKa: z.string().describe("Georgian primary text."),
        headlineKa: z.string().describe("Georgian headline, at most ~40 characters."),
        cta: z.enum(CTA_BUTTONS).describe("Button."),
        captionsNote: z.string().describe("How it reads with the sound off."),
        claimsUsed: z.array(ClaimUsed).max(12).describe("Every claim in the script, with its fact source."),
      }),
    )
    .max(2)
    .describe("1-2 complete video scripts."),
  visualBrief: z
    .object({
      mustShow: z.array(z.string()).max(6).describe("Shots that must be in the ad."),
      shotList: z.array(z.string()).max(10).describe("Every shot to capture, in shooting order."),
      setting: z.string().describe("Where to film."),
      talent: z.string().describe("Who appears (or hands only)."),
      props: z.array(z.string()).max(6).describe("Props needed."),
      assetsWeHave: z.array(z.string()).max(6).describe("Existing footage/photos we can reuse."),
      assetsToShoot: z.array(z.string()).max(6).describe("Footage we must create."),
      avoid: z.array(z.string()).max(5).describe("Visual things to avoid."),
    })
    .describe("Production brief."),
  offer: z
    .object({
      recommended: z.string().describe("An OfferFacts offer name, or 'product alone'."),
      priceGel: z.number().nullable().describe("The OfferFacts price for it."),
      showPriceInAd: z.boolean().describe("Whether to state the price in the ad."),
      whyShowOrHide: z.string().describe("English: the trade-off (hidden price → cheaper conversations but lower order rate)."),
      vsMarket: z.string().describe("English: our price against the market snapshot, with its n."),
      stack: z.array(z.string()).max(6).describe("Offer elements to present, all from OfferFacts."),
      needsOwnerConfirmation: z.array(z.string()).max(4).describe("Terms that would help but must be confirmed before use."),
    })
    .describe("Offer and price recommendation."),
  placements: z
    .object({
      aspect: z.enum(ASPECTS).describe("Primary frame shape."),
      lengthSec: z.number().nullable().describe("Recommended length."),
      placements: z
        .array(z.enum(["facebook_feed", "instagram_feed", "facebook_reels", "instagram_reels", "stories", "messenger_inbox", "audience_network", "marketplace", "other"]))
        .max(9)
        .describe("Where to run it."),
      rationale: z.string().describe("English: why."),
    })
    .describe("Format and placements."),
  avoid: z.array(z.string()).max(6).describe("What not to do, each with the evidence or rule behind it."),
  abTest: z
    .object({
      hypothesis: z.string().describe("English: what we expect and why."),
      variable: z.string().describe("The ONE thing that differs between variants."),
      variants: z
        .array(
          z.object({
            name: z.string().describe("Variant label."),
            description: z.string().describe("What this variant is (refer to a hook or script above)."),
          }),
        )
        .max(3)
        .describe("2-3 variants, identical except for the variable."),
      metric: z.enum(["cost_per_messenger_conversation"]).describe("Primary success metric."),
      guardrail: z.string().describe("Secondary check, e.g. 'orders per 10 conversations' — hiding the price can buy cheap but empty conversations."),
      minConversationsPerVariant: z.number().describe("Code-set from the detectable effect: ~35 per arm detects a 2× difference, ~95 a 1.5×, ~140 a 1.4×."),
      budgetPerVariant: z.number().nullable().describe("Spend per variant in the ad account currency, from recent own cost per conversation (code-filled)."),
      maxDays: z.number().describe("Stop after this many days even if under-powered."),
      decisionRule: z.string().describe("English: when to call a winner, e.g. 'the 90% interval of the conversations-per-spend ratio excludes 1; otherwise keep the cheaper-to-make one'."),
    })
    .describe("The A/B test to run first."),
  confidence: z.enum(["low", "medium", "high"]).describe("Overall confidence (code caps it by group sizes)."),
  caveats: z.array(z.string()).max(6).describe("Limits: sample sizes, one advertiser dominating, proxy metrics, unconfirmed terms."),
});
export type Playbook = z.infer<typeof Playbook>;
