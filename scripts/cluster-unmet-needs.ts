import "dotenv/config";
import { readFileSync } from "fs";
import { requireEnv } from "../src/lib/meta/client";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.SALES_ANALYSIS_MODEL || "google/gemini-2.5-flash-lite";

async function main() {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const path = process.argv[2];
  const lines = readFileSync(path, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const prompt = `Below are ${lines.length} short free-text notes extracted from customer chats with a Georgian
security-camera retailer, describing things customers wanted/asked for/hesitated over that the
business's current offering did not clearly satisfy. Many are near-duplicates in different
wording (English/Georgian/transliterated). Cluster them into 12-18 named buckets covering
distinct underlying customer needs or objections. Respond with ONLY a JSON array, no markdown:
[{"bucket": "short name", "count": number, "examples": ["...", "..."]}]
Sort descending by count. Every input line must be assigned to exactly one bucket.

INPUT:
${lines.map((l, i) => `${i + 1}. ${l}`).join("\n")}`;

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You cluster short customer-feedback notes into named buckets. Output must be a JSON object with a single key \"buckets\" holding the array described." },
        { role: "user", content: prompt },
      ],
    }),
  });

  const json = (await response.json()) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
  if (json.error) throw new Error(json.error.message);
  const content = json.choices?.[0]?.message?.content?.trim() ?? "";
  const cleaned = content.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim();
  const parsed = JSON.parse(cleaned);
  console.log(JSON.stringify(parsed, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
