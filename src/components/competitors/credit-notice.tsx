import { Icon } from "@/components/ui/icon";
import { MIN_CREDIT_USD, remainingCredit } from "@/lib/competitors/models";

/**
 * Shown when the OpenRouter balance is under the reserve kept for the customer Messenger bot (same
 * account): competitor analysis, the advisor and draft checks are paused until it is topped up.
 */
export async function CreditNotice() {
  const credit = await remainingCredit();
  if (credit === null || credit >= MIN_CREDIT_USD()) return null;
  return (
    <div role="status" className="flex items-start gap-2 rounded-md border border-critical/40 bg-critical/5 p-3 text-sm">
      <Icon name="alertCircle" className="mt-0.5 shrink-0 text-critical" />
      <p>
        <span className="font-medium">OpenRouter credit is ${credit.toFixed(2)}.</span> Below ${MIN_CREDIT_USD()} the app stops competitor analysis, the
        advisor and draft checks, so the customer Messenger bot (same account) never runs dry. Top up at{" "}
        <a href="https://openrouter.ai/settings/credits" target="_blank" rel="noreferrer" className="text-accent hover:underline">
          openrouter.ai
        </a>{" "}
        and everything resumes by itself.
      </p>
    </div>
  );
}
