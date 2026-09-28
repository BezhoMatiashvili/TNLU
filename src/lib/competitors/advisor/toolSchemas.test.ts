import { test } from "node:test";
import assert from "node:assert/strict";
import { toToolSchema } from "@/lib/competitors/models";
import { TOOL_ARGS, clampLimit, isToolName, normalizeArgs, parseToolArgs } from "./toolSchemas";

test("empty strings and nulls mean 'not given'; numeric strings become numbers", () => {
  assert.deepEqual(normalizeArgs({ text: "", tier: null, productType: " solar_4g ", limit: "20" }), { productType: "solar_4g", limit: 20 });
  assert.deepEqual(normalizeArgs({ hookDevice: "any", archetype: "any", tier: "winner" }), { tier: "winner" });
  assert.deepEqual(normalizeArgs("nope"), {});
  assert.deepEqual(normalizeArgs([1, 2]), {});
});

test("valid arguments parse, GPT-style blanks included", () => {
  const res = parseToolArgs("search_ads", JSON.stringify({ productType: "solar_4g", tier: "winner", text: "", hookDevice: "caught_on_camera", limit: 5 }));
  assert.ok(res.ok);
  if (res.ok) assert.deepEqual(res.args, { productType: "solar_4g", tier: "winner", hookDevice: "caught_on_camera", limit: 5 });
  assert.ok(parseToolArgs("list_products", "").ok);
  assert.ok(parseToolArgs("winning_patterns", '{"productType":"autonomous_outdoor","source":"own"}').ok);
});

test("invalid arguments come back as a readable message, not an exception", () => {
  const badEnum = parseToolArgs("search_ads", '{"tier":"best"}');
  assert.equal(badEnum.ok, false);
  if (!badEnum.ok) assert.match(badEnum.error, /tier/);
  const badJson = parseToolArgs("get_ad", "{id:");
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.match(badJson.error, /not valid JSON/);
  const missing = parseToolArgs("check_copy", '{"productSku":"solar-4g"}');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /primaryText/);
});

test("limits are clamped to 1-12", () => {
  assert.equal(clampLimit(undefined), 8);
  assert.equal(clampLimit(50), 12);
  assert.equal(clampLimit(0), 1);
  assert.equal(clampLimit(3.6), 4);
});

test("every tool schema renders as a JSON object schema for the model", () => {
  for (const [name, schema] of Object.entries(TOOL_ARGS)) {
    assert.ok(isToolName(name));
    const json = toToolSchema(schema);
    assert.equal(json.type, "object", name);
    assert.equal(json.$schema, undefined, name);
  }
  assert.equal(isToolName("drop_table"), false);
});
