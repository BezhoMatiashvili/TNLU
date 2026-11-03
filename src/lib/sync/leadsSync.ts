import { prisma } from "@/lib/db";
import { describeError, graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";

export type LeadgenForm = { id: string; name?: string };

type LeadFieldDatum = { name: string; values: string[] };

export type LeadFields = {
  id: string;
  created_time: string;
  ad_id?: string;
  campaign_id?: string;
  field_data: LeadFieldDatum[];
};

export const FAILED_FORMS_CAP = 50;

export type FailedForm = { id: string; name: string | null; error: string };

/** The run's bookkeeping, stored as the SyncRun's rawLog. */
export type LeadsSyncLog = { forms: number; failed: number; failedForms: FailedForm[] };

export type LeadsSyncDeps = {
  pageId: string;
  listForms: () => AsyncIterable<LeadgenForm[]>;
  listLeads: (formId: string) => AsyncIterable<LeadFields[]>;
  upsertLead: (pageId: string, form: LeadgenForm, lead: LeadFields) => Promise<void>;
};

function extractContact(fieldData: LeadFieldDatum[]) {
  const get = (key: string) => fieldData.find((f) => f.name.toLowerCase() === key)?.values?.[0];
  return {
    fullName: get("full_name") ?? get("name") ?? null,
    email: get("email") ?? null,
    phone: get("phone_number") ?? get("phone") ?? null,
  };
}

async function prismaUpsertLead(pageId: string, form: LeadgenForm, lead: LeadFields): Promise<void> {
  const { fullName, email, phone } = extractContact(lead.field_data);
  const hasContactInfo = Boolean(email || phone);

  await prisma.lead.upsert({
    where: { leadId: lead.id },
    create: {
      leadId: lead.id,
      pageId,
      formId: form.id,
      formName: form.name ?? null,
      campaignId: lead.campaign_id ?? null,
      adId: lead.ad_id ?? null,
      createdTime: new Date(lead.created_time),
      fullName,
      email,
      phone,
      hasContactInfo,
      rawFieldData: lead.field_data,
      rawJson: lead,
    },
    update: {
      fullName,
      email,
      phone,
      hasContactInfo,
      rawFieldData: lead.field_data,
      rawJson: lead,
    },
  });
}

/** The walk's bookkeeping rides on the error it stops with, so the failed run's row still lists the forms. */
function withRawLog(err: unknown, log: LeadsSyncLog): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, { rawLog: log });
}

/**
 * Every form's leads, one form at a time and each on its own: a form Meta won't serve (archived, an
 * ad account this token lost) is recorded and the rest still sync. The job fails only when every
 * form failed — then nothing was collected, and that is what a failed run must say.
 */
export async function walkLeads(deps: LeadsSyncDeps): Promise<{ recordsSynced: number; rawLog: LeadsSyncLog }> {
  const log: LeadsSyncLog = { forms: 0, failed: 0, failedForms: [] };
  let recordsSynced = 0;

  try {
    for await (const formsPage of deps.listForms()) {
      for (const form of formsPage) {
        log.forms += 1;
        try {
          for await (const leadsPage of deps.listLeads(form.id)) {
            for (const lead of leadsPage) {
              await deps.upsertLead(deps.pageId, form, lead);
              recordsSynced += 1;
            }
          }
        } catch (err) {
          log.failed += 1;
          if (log.failedForms.length < FAILED_FORMS_CAP) {
            log.failedForms.push({ id: form.id, name: form.name ?? null, error: describeError(err).slice(0, 300) });
          }
        }
      }
    }
  } catch (err) {
    // The forms listing itself failed: there is no way to go on.
    throw withRawLog(err, log);
  }

  if (log.forms > 0 && log.failed === log.forms) {
    const first = log.failedForms[0];
    throw withRawLog(new Error(`all ${log.forms} lead form(s) failed — first, form ${first?.id}: ${first?.error}`), log);
  }
  return { recordsSynced, rawLog: log };
}

/**
 * Lead Ads forms are a Page edge, independent of which ad account ran them,
 * so this returns every form/lead the Page has regardless of which of the
 * synced ad accounts (see META_AD_ACCOUNT_IDS) actually ran the campaign.
 * As of Milestone 4 verification this reliably returned zero forms — the
 * only ad account the System User could read at the time (the dedicated
 * one) had never run a lead-generation-objective campaign. The System User
 * was later also assigned the shared personal ad account (which does have
 * real TNLU lead-gen activity mixed in with other businesses' campaigns),
 * so this should now surface real leads on the next sync — if it still
 * returns zero, re-check the Page's leadgen_forms directly before assuming
 * this is the same pre-existing access gap.
 */
export async function syncLeads(): Promise<{ recordsSynced: number; rawLog: LeadsSyncLog }> {
  const pageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(pageId);

  return walkLeads({
    pageId,
    listForms: () =>
      graphPaginate<LeadgenForm>(`${pageId}/leadgen_forms`, {
        accessToken: pageToken,
        params: { fields: "name" },
      }),
    listLeads: (formId) =>
      graphPaginate<LeadFields>(`${formId}/leads`, {
        accessToken: pageToken,
        params: { fields: "created_time,ad_id,campaign_id,field_data" },
      }),
    upsertLead: prismaUpsertLead,
  });
}
