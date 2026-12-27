import { spawn } from "node:child_process";
import { writeFileSync, chmodSync } from "node:fs";
import { CHATGPT_CALLBACK_PATH } from "./chatgpt-oauth";

/** Every installation talks to its own daemon; that daemon handles controller authentication. */
export async function runDeploymentCli(argv: string[]): Promise<number | undefined> {
  if (argv[0] !== "deployment" && argv[0] !== "chatgpt") return undefined;
  const port = process.env.AGENT_CANVAS_DAEMON_PORT ?? "43187";
  const origin = `http://127.0.0.1:${port}`;
  const option = (name: string) => {
    const index = argv.indexOf(name);
    return index < 0 ? undefined : argv[index + 1];
  };
  async function request(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
      redirect: "error",
    });
    const result = await response.json();
    if (!response.ok)
      throw new Error(
        (result as { error?: string }).error ?? `Daemon request failed (${response.status}).`,
      );
    return result;
  }
  try {
    let result: unknown;
    if (argv[0] === "deployment" && argv[1] === "status") result = await request("/api/deployment");
    else if (argv[0] === "deployment" && argv[1] === "initialize") {
      const name = option("--name"),
        memberName = option("--member");
      if (!name || !memberName)
        throw new Error(
          "Use deployment initialize --name TEAM --member YOUR_NAME [--controller HOST_ID].",
        );
      result = await request("/api/deployment/initialize", {
        name,
        memberName,
        controllerHostId: option("--controller"),
      });
    } else if (argv[0] === "deployment" && argv[1] === "invite") {
      const memberId = option("--member-id"),
        name = option("--name");
      if (!memberId && !name)
        throw new Error(
          "Use deployment invite --name MEMBER or --member-id YOUR_MEMBER_ID for another device.",
        );
      result = await request("/api/deployment/invitations", { memberId, name });
    } else if (argv[0] === "deployment" && argv[1] === "join") {
      const invitation = argv.includes("--stdin")
        ? (await new Response(Bun.stdin.stream()).text()).trim()
        : argv[2];
      if (!invitation || invitation.length > 8192)
        throw new Error("Use deployment join INVITATION, or pipe it to deployment join --stdin.");
      result = await request("/api/deployment/join", { invitation });
    } else if (argv[0] === "deployment" && argv[1] === "security-backup") {
      const path = option("--output");
      if (!path) throw new Error("Use deployment security-backup --output PRIVATE_FILE.json.");
      const backup = await request("/api/deployment/security-backup");
      writeFileSync(path, JSON.stringify(backup, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      chmodSync(path, 0o600);
      result = { saved: path, activeBrowserSessionsIncluded: false };
    } else if (argv[0] === "deployment" && argv[1] === "browser-invite") {
      const email = option("--email");
      if (!email)
        throw new Error(
          "Use deployment browser-invite --email GOOGLE_EMAIL [--self] [--name NAME].",
        );
      result = await request("/api/deployment/browser/invitations", {
        email,
        name: option("--name"),
        self: argv.includes("--self"),
        memberId: option("--member-id"),
      });
    } else if (argv[0] === "deployment" && argv[1] === "browser-revoke") {
      const memberId = option("--member-id");
      if (!memberId) throw new Error("Use deployment browser-revoke --member-id MEMBER_ID.");
      result = await request(
        `/api/deployment/browser/members/${encodeURIComponent(memberId)}`,
        undefined,
        "DELETE",
      );
    } else if (argv[0] === "deployment" && argv[1] === "execution-profiles") {
      result = argv.includes("--stdin")
        ? await request(
            "/api/deployment/execution-profiles",
            JSON.parse(await new Response(Bun.stdin.stream()).text()),
            "PUT",
          )
        : await request("/api/deployment/execution-profiles");
    } else if (argv[0] === "deployment" && ["share-host", "share-session"].includes(argv[1]!)) {
      const id = argv[2],
        memberId = option("--member-id");
      const kind = argv[1] === "share-host" ? "host" : "session";
      const access = kind === "host" ? "use" : (option("--access") ?? "read");
      if (!id || !memberId || (kind === "session" && !["read", "full"].includes(access)))
        throw new Error(
          "Use deployment share-host|share-session RESOURCE_ID --member-id MEMBER_ID [--access read|full].",
        );
      const path = `/api/deployment/sharing/${kind}/${encodeURIComponent(id)}`;
      const current = (await request(path)) as { grants: { memberId: string; access: string }[] };
      result = await request(
        path,
        {
          grants: [
            ...current.grants.filter((grant) => grant.memberId !== memberId),
            { memberId, access },
          ],
        },
        "PUT",
      );
    } else if (argv[0] === "chatgpt" && argv[1] === "accounts")
      result = await request("/api/chatgpt/accounts");
    else if (argv[0] === "chatgpt" && argv[1] === "login") {
      const { authorizationUrl } = (await request("/api/chatgpt/oauth/start", {
        connectionId: option("--account"),
        redirectUri: `${origin}${CHATGPT_CALLBACK_PATH}`,
      })) as { authorizationUrl: string };
      if (process.platform === "darwin")
        spawn("open", [authorizationUrl], { stdio: "ignore" }).unref();
      else process.stdout.write(`${authorizationUrl}\n`);
      process.stdout.write(
        "Finish sign-in in your browser, then run agent-canvas chatgpt accounts.\n",
      );
      return 0;
    } else
      throw new Error(
        "Commands: deployment status|initialize|invite|join|browser-invite|browser-revoke|execution-profiles|share-host|share-session|security-backup; chatgpt accounts|login.",
      );
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    return 1;
  }
}
