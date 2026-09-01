import { prisma } from "@/lib/db";
import { graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";

type LeadgenForm = { id: string; name?: string };

type LeadFieldDatum = { name: string; values: string[] };

type LeadFields = {
  id: string;
  created_time: string;
  ad_id?: string;
  campaign_id?: string;
  field_data: LeadFieldDatum[];
};

function extractContact(fieldData: LeadFieldDatum[]) {
  const get = (key: string) => fieldData.find((f) => f.name.toLowerCase() === key)?.values?.[0];
  return {
    fullName: get("full_name") ?? get("name") ?? null,
    email: get("email") ?? null,
    phone: get("phone_number") ?? get("phone") ?? null,
  };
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
export async function syncLeads(): Promise<{ recordsSynced: number }> {
  const pageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(pageId);
  let recordsSynced = 0;

  for await (const formsPage of graphPaginate<LeadgenForm>(`${pageId}/leadgen_forms`, {
    accessToken: pageToken,
    params: { fields: "name" },
  })) {
    for (const form of formsPage) {
      for await (const leadsPage of graphPaginate<LeadFields>(`${form.id}/leads`, {
        accessToken: pageToken,
        params: { fields: "created_time,ad_id,campaign_id,field_data" },
      })) {
        for (const lead of leadsPage) {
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
          recordsSynced += 1;
        }
      }
    }
  }

  return { recordsSynced };
}
