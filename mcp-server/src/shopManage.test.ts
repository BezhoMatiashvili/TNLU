import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyMessaged, recipientTargetId, type SentRecords } from "./shopManage.js";

const NOW = Date.parse("2026-11-03T12:00:00Z");
const TEXT = "გამარჯობა! დღეს 220₾-ად";

/** A fake of what earlier sends left in the database, recording what each lookup was asked. */
function records(data: {
  tagged?: string[];
  logged?: string[];
  pageMessages?: { conversationId: string; messageText: string | null }[];
}) {
  const asked: { targetIds?: string[]; since?: Date } = {};
  const fake: SentRecords = {
    async taggedMessages() {
      return data.tagged ?? [];
    },
    async loggedRecipients(targetIds) {
      asked.targetIds = targetIds;
      return (data.logged ?? []).filter((id) => targetIds.includes(id));
    },
    async pageMessagesSince(_ids, since) {
      asked.since = since;
      return data.pageMessages ?? [];
    },
  };
  return { fake, asked };
}

test("a chat the sync already stripped of its tag is still skipped: the per-recipient log row says it was sent", async () => {
  const { fake, asked } = records({ logged: [recipientTargetId("today-220", "t_1")] });
  const sent = await alreadyMessaged(["t_1", "t_2"], "today-220", TEXT, fake, NOW);
  assert.deepEqual([...sent], [["t_1", 'already got this message (tag "today-220")']]);
  assert.deepEqual(asked.targetIds, ["today-220:t_1", "today-220:t_2"]);
});

test("a message row still carrying the tag counts, as before", async () => {
  const { fake } = records({ tagged: ["t_2"] });
  assert.deepEqual([...(await alreadyMessaged(["t_1", "t_2"], "x", TEXT, fake, NOW)).keys()], ["t_2"]);
});

test("the Page's own message with exactly this text in the last 48 h counts, whatever the tag", async () => {
  const { fake, asked } = records({
    pageMessages: [
      { conversationId: "t_1", messageText: TEXT }, // e.g. yesterday's auto tag, then a resend today
      { conversationId: "t_2", messageText: `${TEXT}!` }, // not the same text
      { conversationId: "t_3", messageText: null }, // a photo row
      { conversationId: "t_other", messageText: TEXT }, // not asked about
    ],
  });
  const sent = await alreadyMessaged(["t_1", "t_2", "t_3"], "auto-2026-11-03-abc", TEXT, fake, NOW);
  assert.deepEqual([...sent], [["t_1", "already got exactly this text from the Page in the last 48 h"]]);
  assert.equal(asked.since?.toISOString(), "2026-11-01T12:00:00.000Z", "48 hours back");
});

test("a tag that itself holds ':' is matched whole, never split", async () => {
  const tag = "promo:nov:3";
  const { fake } = records({ logged: [recipientTargetId(tag, "t_9"), "promo:t_9"] });
  assert.deepEqual([...(await alreadyMessaged(["t_9"], tag, TEXT, fake, NOW)).keys()], ["t_9"]);
  assert.deepEqual([...(await alreadyMessaged(["t_9"], "promo", TEXT, records({ logged: [recipientTargetId(tag, "t_9")] }).fake, NOW)).keys()], []);
});

test("nothing recorded: everyone may be messaged", async () => {
  assert.equal((await alreadyMessaged(["t_1"], "x", TEXT, records({}).fake, NOW)).size, 0);
});
