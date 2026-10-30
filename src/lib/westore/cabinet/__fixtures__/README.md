Pages from the Westore merchant cabinet (westore.ge/platform), captured read-only on 2026-10-30 from
TNLU's own account and redacted before commit:

- the customer's name, phone and address are replaced with fake values (phone 555000001);
- csrf tokens are replaced with `c5…c5` (64 hex chars); the session cookie never left the server;
- IBANs, 11-digit personal ids and 9-digit company codes are replaced with zeros.

`login-redirect.json` / `dashboard-no-session.json` record how the cabinet answers a good login
(302 → /platform/dashboard.php) and a request without a session (302 → ../login.php).
Refresh them with scripts/westore-probe.ts when Westore changes its pages; never commit a page
without running the same redaction.
