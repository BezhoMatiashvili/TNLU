const MIN_SECRET_LENGTH = 32;
const PLACEHOLDER_VALUES = new Set(["changeme", "change-me", "change_me"]);

/**
 * Called wherever a security-critical shared secret (SESSION_SECRET,
 * INTERNAL_API_TOKEN) is read. `.env.example` ships "changeme" for both — if an
 * operator ever copies it without overriding these two lines, session forgery and
 * the internal-token bypass become trivial with zero runtime warning. Failing
 * loudly here is intentional: a broken app is a far better outcome than a silent
 * backdoor on a live system handling real customer data.
 */
export function assertStrongSecret(name: string, value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed || PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) {
    throw new Error(`${name} is not set to a real secret — check your .env file.`);
  }
  if (trimmed.length < MIN_SECRET_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters long.`);
  }
  return trimmed;
}
