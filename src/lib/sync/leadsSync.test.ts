import { test } from "node:test";
import assert from "node:assert/strict";
import { MetaApiError } from "@/lib/meta/client";
import { walkLeads, type LeadFields, type LeadgenForm, type LeadsSyncDeps, type LeadsSyncLog } from "./leadsSync";

// The leads walk against scripted forms and leads and an in-memory store. Nothing here touches Meta.

const lead = (id: string): LeadFields => ({ id, created_time: "2026-11-03T08:00:00+0000", field_data: [{ name: "phone_number", values: ["555000001"] }] });

function world(forms: LeadgenForm[], leadsByForm: Record<string, LeadFields[] | Error>) {
  const stored: string[] = [];
  const deps: LeadsSyncDeps = {
    pageId: "page-1",
    async *listForms() {
      yield forms;
    },
    listLeads(formId) {
      return (async function* () {
        const leads = leadsByForm[formId];
        if (leads instanceof Error) throw leads;
        yield leads ?? [];
      })();
    },
    async upsertLead(_pageId, _form, l) {
      stored.push(l.id);
    },
  };
  return { deps, stored };
}

test("one form Meta won't serve is recorded, and the other forms' leads still sync", async () => {
  const { deps, stored } = world([{ id: "f1", name: "Solar" }, { id: "f2", name: "Archived" }, { id: "f3" }], {
    f1: [lead("l1"), lead("l2")],
    f2: new MetaApiError("(#100) Object with ID 'f2' does not exist", 100, 33),
    f3: [lead("l3")],
  });
  const { recordsSynced, rawLog } = await walkLeads(deps);
  assert.equal(recordsSynced, 3);
  assert.deepEqual(stored, ["l1", "l2", "l3"]);
  assert.equal(rawLog.forms, 3);
  assert.equal(rawLog.failed, 1);
  assert.deepEqual(rawLog.failedForms.map(({ id, name }) => ({ id, name })), [{ id: "f2", name: "Archived" }]);
  assert.match(rawLog.failedForms[0].error, /does not exist/);
});

test("the job fails only when every form failed — with the forms on the error for the SyncRun row", async () => {
  const { deps } = world([{ id: "f1" }, { id: "f2" }], {
    f1: new MetaApiError("(#200) Requires leads_retrieval permission", 200),
    f2: new MetaApiError("(#200) Requires leads_retrieval permission", 200),
  });
  const err = (await walkLeads(deps).catch((e: unknown) => e)) as Error & { rawLog?: LeadsSyncLog };
  assert.ok(err instanceof Error);
  assert.match(err.message, /all 2 lead form\(s\) failed — first, form f1: \(#200\) Requires leads_retrieval/);
  assert.equal(err.rawLog?.failed, 2);
});

test("no forms at all is a successful, empty run", async () => {
  const { deps } = world([], {});
  assert.deepEqual(await walkLeads(deps), { recordsSynced: 0, rawLog: { forms: 0, failed: 0, failedForms: [] } });
});

test("a failing forms listing fails the job", async () => {
  const { deps } = world([], {});
  deps.listForms = async function* () {
    yield [];
    throw new MetaApiError("Error validating access token", 190);
  };
  await assert.rejects(walkLeads(deps), /Error validating access token/);
});
