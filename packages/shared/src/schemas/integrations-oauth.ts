/**
 * Trust-boundary schema for the `GET /api/integrations/oauth/callback` route
 * (issue #9 item 5(b), follow-up to U14 — "human-control browser handoff"
 * surface). The caller here is the third-party OAuth provider redirecting an
 * end user's browser back to the loopback daemon: `state` and `code` are
 * attacker-influenced query values, which is why this route is on the
 * trust-boundary list even though it carries no JSON body.
 *
 * The route builds this object explicitly from named
 * `url.searchParams.get(...)` calls (never `Object.fromEntries`, which would
 * silently reinterpret repeated query keys), so unrecognized extra query
 * params from the provider are already excluded before this schema ever
 * sees them — there is nothing to tolerate or reject at the object-shape
 * level. What the schema fixes at the trust boundary is the type: it turns
 * the implicit "these are strings because URLSearchParams says so" cast into
 * an explicit, checked contract.
 */
import { z } from "zod";

export type OAuthCallbackQuery = { state: string; code: string };

export const oauthCallbackQuerySchema: z.ZodType<OAuthCallbackQuery> = z.object({
  state: z.string(),
  code: z.string(),
});
