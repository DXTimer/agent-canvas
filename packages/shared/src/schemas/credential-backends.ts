/**
 * Trust-boundary schema for `daemon/src/integrations/credential-backend-http-routes.ts`
 * (issue #9 item 5(b), follow-up to U14).
 *
 * `POST /api/credential-backends/proposals` is gated by
 * `requireProtectedControlRequest` — the same loopback-plus-approved-origin
 * check as `auth/human-control-http-routes.ts`. Browser and daemon are the
 * same deploy unit on that surface, so this schema is STRICT (unrecognized
 * fields are a caller bug, not a rolling-upgrade compatibility concern), and
 * `kind`/`requestSurface` may stay closed `z.enum`s for the same reason U14's
 * `humanControlPresenceOptionsRequestSchema` closes its `action` enum: there
 * is no differently-versioned paired daemon on the other end of this route.
 */
import { z } from "zod";
import type { ProposeCredentialBackendProfileRequest } from "../credential-backends";

export const proposeCredentialBackendProfileRequestSchema: z.ZodType<ProposeCredentialBackendProfileRequest> =
  z.strictObject({
    profileId: z.string(),
    kind: z.enum(["infisical"]),
    hostId: z.string(),
    apiUrl: z.string(),
    projectId: z.string(),
    environment: z.string(),
    secretPath: z.string(),
    requestSurface: z.enum(["control_form", "agent_mcp", "human_cli", "remote_daemon"]),
  });
