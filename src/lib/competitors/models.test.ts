import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { stripArrayBounds, truncateToSchema } from "./models";

const Schema = z.object({
  tags: z.array(z.string()).max(2),
  nested: z.object({ scores: z.array(z.number()).max(1) }).nullable(),
  rows: z.array(z.object({ items: z.array(z.string()).max(1) })).max(2),
});
const json = z.toJSONSchema(Schema, { target: "draft-7" }) as Record<string, unknown>;

test("stripArrayBounds removes every maxItems/minItems and keeps the rest", () => {
  const stripped = JSON.stringify(stripArrayBounds(json));
  assert.ok(!stripped.includes("maxItems"));
  assert.ok(!stripped.includes("minItems"));
  assert.ok(stripped.includes('"tags"'));
});

test("truncateToSchema cuts arrays to their caps, through nullable objects and nested arrays", () => {
  const over = {
    tags: ["a", "b", "c"],
    nested: { scores: [1, 2, 3] },
    rows: [{ items: ["x", "y"] }, { items: [] }, { items: ["z"] }],
  };
  const cut = truncateToSchema(over, json as never);
  assert.deepEqual(cut, { tags: ["a", "b"], nested: { scores: [1] }, rows: [{ items: ["x"] }, { items: [] }] });
  assert.ok(Schema.safeParse(cut).success);
});

test("truncateToSchema leaves nulls and in-bounds values alone", () => {
  const ok = { tags: ["a"], nested: null, rows: [] };
  assert.deepEqual(truncateToSchema(ok, json as never), ok);
});
