import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  IntegrationAuthorizationRequestResponse,
  IntegrationCatalogResponse,
  ProposeIntegrationSetupRequest,
} from "@agent-canvas/shared";

type CliIo = {
  stdout(value: string): void;
  stderr(value: string): void;
  readStdin(): Promise<string>;
};

const SOURCE_CAPTURE_TOOLS = Object.freeze({
  file: "capture_local_file_context",
  directory: "capture_local_directory_context",
  postgresql: "capture_postgresql_context",
  notion: "capture_notion_context",
  linear: "capture_linear_context",
  posthog: "capture_posthog_context",
  "better-stack": "capture_better_stack_logs_context",
});

type AgentToolCaller = (
  baseUrl: URL,
  token: string,
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export async function runIntegrationSetupCli({
  argv,
  fetchImpl = fetch,
  env = process.env,
  io,
  callAgentTool = callAgentToolViaMcp,
}: {
  argv: string[];
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  io: CliIo;
  callAgentTool?: AgentToolCaller;
}) {
  try {
    const parsed = parseArgs(argv);
    const baseUrl = normalizedDaemonUrl(parsed.options.daemon ?? env.AGENT_CANVAS_DAEMON_URL);
    const hostId = parsed.options.host;
    let result: unknown;

    switch (parsed.command) {
      case "integrations.catalog":
        rejectPositionals(parsed);
        result = await requestJson(fetchImpl, endpoint(baseUrl, "/api/integrations", hostId));
        break;
      case "integrations.inspect": {
        const id = onlyPositional(parsed, "integrations inspect requires an id.");
        const snapshot = (await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/api/integrations", hostId),
        )) as IntegrationCatalogResponse;
        result = inspectCatalog(snapshot, id);
        break;
      }
      case "integrations.propose": {
        rejectPositionals(parsed);
        const body = await requiredJson(parsed, io, "propose requires --json <setup-request>.");
        const requestedHostId =
          hostId ?? (typeof body.hostId === "string" ? body.hostId : undefined);
        const setupRequest = {
          ...body,
          hostId: requestedHostId,
          requestSurface: "human_cli",
        } as ProposeIntegrationSetupRequest;
        result = await requestJson(fetchImpl, endpoint(baseUrl, "/api/integration-setup-plans"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(setupRequest),
        });
        break;
      }
      case "integrations.request": {
        rejectPositionals(parsed);
        const setupPlanId = required(
          parsed.options.plan,
          "request requires --plan <setup-plan-id>.",
        );
        const cancelHandle = randomBytes(32).toString("base64url");
        const cancelHandleDigest = createHash("sha256").update(cancelHandle).digest("hex");
        const response = (await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/api/integration-authorization-requests"),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ setupPlanId, hostId, cancelHandleDigest }),
          },
        )) as IntegrationAuthorizationRequestResponse;
        result = response.cancelHandleAccepted ? { ...response, cancelHandle } : response;
        break;
      }
      case "integrations.install-request": {
        rejectPositionals(parsed);
        rejectHost(hostId, "Managed CLI installation requests");
        const setupPlanId = required(
          parsed.options.plan,
          "install-request requires --plan <setup-plan-id>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/api/integration-managed-cli-installations"),
          jsonPost({ setupPlanId }),
        );
        break;
      }
      case "integrations.install-status": {
        rejectPositionals(parsed);
        rejectHost(hostId, "Managed CLI installation status");
        const requestId = required(
          parsed.options.request,
          "install-status requires --request <installation-request-id>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(
            baseUrl,
            `/api/integration-managed-cli-installations/${encodeURIComponent(requestId)}/review`,
          ),
        );
        break;
      }
      case "integrations.status": {
        rejectPositionals(parsed);
        const requestId = required(
          parsed.options.request,
          "status requires --request <authorization-request-id>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(
            baseUrl,
            `/api/integration-authorization-requests/${encodeURIComponent(requestId)}`,
            hostId,
          ),
        );
        break;
      }
      case "integrations.verify": {
        rejectPositionals(parsed);
        const instanceId = required(
          parsed.options.instance,
          "verify requires --instance <integration-instance-id>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(
            baseUrl,
            `/api/integration-instances/${encodeURIComponent(instanceId)}/verify`,
            hostId,
          ),
          { method: "POST" },
        );
        break;
      }
      case "auth.requests.list":
        rejectPositionals(parsed);
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/api/integration-authorization-requests", hostId),
        );
        break;
      case "auth.requests.cancel": {
        rejectPositionals(parsed);
        const requestId = required(
          parsed.options.request,
          "auth requests cancel requires --request <authorization-request-id>.",
        );
        const cancelHandle = required(
          parsed.options["cancel-handle"],
          "auth requests cancel requires --cancel-handle <request-owned-handle>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(
            baseUrl,
            `/api/integration-authorization-requests/${encodeURIComponent(requestId)}/cancel`,
          ),
          jsonPost({ cancelHandle, hostId }),
        );
        break;
      }
      case "auth.fulfill": {
        rejectHost(hostId, "Authorization fulfillment handoff");
        const requestId = onlyPositional(
          parsed,
          "auth fulfill requires an authorization request id.",
        );
        const authorization = await requestJson(
          fetchImpl,
          endpoint(
            baseUrl,
            `/api/integration-authorization-requests/${encodeURIComponent(requestId)}`,
          ),
        );
        result = {
          authorization,
          handoffUrl: controlHandoffUrl(env.AGENT_CANVAS_CONTROL_URL, requestId),
        };
        break;
      }
      case "sources.capture": {
        rejectHost(hostId, "Source capture");
        const kind = onlyPositional(parsed, "sources capture requires a source kind.");
        const tool = SOURCE_CAPTURE_TOOLS[kind as keyof typeof SOURCE_CAPTURE_TOOLS];
        if (!tool) {
          throw new Error(`Unsupported source capture kind: ${kind}.`);
        }
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          tool,
          await requiredJson(parsed, io, "sources capture requires --json <request>."),
        );
        break;
      }
      case "sources.refresh": {
        rejectPositionals(parsed);
        rejectHost(hostId, "Source refresh");
        const sourceId = required(
          parsed.options.source,
          "sources refresh requires --source <source-item-id>.",
        );
        const capabilityProfileId = required(
          parsed.options.profile,
          "sources refresh requires --profile <capability-profile-id>.",
        );
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          "refresh_context_source",
          {
            ...(await optionalJson(parsed, io)),
            sourceItemId: sourceId,
            capabilityProfileId,
          },
        );
        break;
      }
      case "sources.request-write": {
        rejectPositionals(parsed);
        rejectHost(hostId, "Provider write request");
        const integrationInstanceId = required(
          parsed.options.instance,
          "sources request-write requires --instance <integration-instance-id>.",
        );
        const capabilityProfileId = required(
          parsed.options.profile,
          "sources request-write requires --profile <capability-profile-id>.",
        );
        const capability = required(
          parsed.options.capability,
          "sources request-write requires --capability <provider-capability>.",
        );
        const resourceScope = required(
          parsed.options["resource-scope"],
          "sources request-write requires --resource-scope <exact-resource>.",
        );
        const idempotencyKey = required(
          parsed.options["idempotency-key"],
          "sources request-write requires --idempotency-key <stable-request-key>.",
        );
        const ttlText = parsed.options["ttl-seconds"];
        const ttlSeconds = ttlText === undefined ? undefined : Number(ttlText);
        if (
          ttlSeconds !== undefined &&
          (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86_400)
        ) {
          throw new Error("--ttl-seconds must be an integer between 60 and 86400.");
        }
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          "request_provider_write_access",
          {
            integrationInstanceId,
            capabilityProfileId,
            capability,
            resourceScope,
            idempotencyKey,
            ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
          },
        );
        break;
      }
      case "work.start":
        rejectPositionals(parsed);
        rejectHost(hostId, "Work start");
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          "start_context_work",
          await requiredJson(parsed, io, "work start requires --json <request>."),
        );
        break;
      case "work.continue":
      case "work.rerun": {
        rejectPositionals(parsed);
        rejectHost(hostId, `Work ${parsed.command.split(".")[1]}`);
        const runId = required(
          parsed.options.run,
          `${parsed.command} requires --run <work-run-id>.`,
        );
        const operation = parsed.command.split(".")[1] as "continue" | "rerun";
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          operation === "continue" ? "continue_context_work" : "rerun_context_work",
          {
            ...(await requiredJson(parsed, io, `${parsed.command} requires --json <request>.`)),
            runId,
          },
        );
        break;
      }
      case "work.reproduce": {
        rejectPositionals(parsed);
        rejectHost(hostId, "Work reproduce");
        const runId = required(parsed.options.run, "work reproduce requires --run <work-run-id>.");
        result = await callAgentTool(
          baseUrl,
          sessionCapability(parsed, env),
          "reproduce_context_work",
          { runId },
        );
        break;
      }
      case "triggers.status":
      case "triggers.diagnostics": {
        rejectPositionals(parsed);
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, `/v3/canvas/triggers/${parsed.command.split(".")[1]}`, hostId),
        );
        break;
      }
      case "triggers.repair": {
        rejectPositionals(parsed);
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/v3/canvas/triggers/repair", hostId),
          jsonPost({}),
        );
        break;
      }
      case "triggers.inspect": {
        rejectPositionals(parsed);
        const releaseId = required(
          parsed.options.release,
          "triggers inspect requires --release <release-id>.",
        );
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, `/v3/canvas/triggers/inspect/${encodeURIComponent(releaseId)}`, hostId),
        );
        break;
      }
      case "triggers.check":
      case "triggers.preview":
      case "triggers.publish":
      case "triggers.lifecycle": {
        rejectPositionals(parsed);
        const operation = parsed.command.split(".")[1];
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, `/v3/canvas/triggers/${operation}`, hostId),
          jsonPost(await requiredJson(parsed, io, `${parsed.command} requires --json <request>.`)),
        );
        break;
      }
      case "triggers.test": {
        rejectPositionals(parsed);
        const releaseId = required(
          parsed.options.release,
          "triggers test requires --release <release-id>.",
        );
        const body = await requiredJson(parsed, io, "triggers test requires --json <request>.");
        result = await requestJson(
          fetchImpl,
          endpoint(baseUrl, "/v3/canvas/triggers/test", hostId),
          jsonPost({ ...body, release_id: releaseId }),
        );
        break;
      }
    }
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

type Command =
  | "integrations.catalog"
  | "integrations.inspect"
  | "integrations.propose"
  | "integrations.install-request"
  | "integrations.install-status"
  | "integrations.request"
  | "integrations.status"
  | "integrations.verify"
  | "auth.requests.list"
  | "auth.requests.cancel"
  | "auth.fulfill"
  | "sources.capture"
  | "sources.refresh"
  | "sources.request-write"
  | "work.start"
  | "work.continue"
  | "work.rerun"
  | "work.reproduce"
  | "triggers.status"
  | "triggers.diagnostics"
  | "triggers.repair"
  | "triggers.inspect"
  | "triggers.check"
  | "triggers.preview"
  | "triggers.publish"
  | "triggers.lifecycle"
  | "triggers.test";

type ParsedArgs = {
  command: Command;
  positionals: string[];
  options: Record<string, string | undefined>;
};

function parseArgs(argv: string[]): ParsedArgs {
  const command = commandFrom(argv);
  const offset = command.split(".").length;
  const options: Record<string, string | undefined> = {};
  const positionals: string[] = [];
  const allowedOptions = new Set([
    "daemon",
    "host",
    "json",
    "plan",
    "request",
    "instance",
    "source",
    "run",
    "profile",
    "capability",
    "resource-scope",
    "ttl-seconds",
    "idempotency-key",
    "cancel-handle",
    "session-token",
    "release",
  ]);
  for (let index = offset; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equal = token.indexOf("=");
    const name = token.slice(2, equal < 0 ? undefined : equal);
    if (!allowedOptions.has(name)) throw new Error(`Unknown CLI option: --${name}`);
    const value = equal >= 0 ? token.slice(equal + 1) : argv[++index];
    if (!value) throw new Error(`CLI option --${name} requires a value.`);
    if (options[name] !== undefined) throw new Error(`CLI option --${name} was provided twice.`);
    options[name] = value;
  }
  return { command, positionals, options };
}

function sessionCapability(parsed: ParsedArgs, env: Record<string, string | undefined>) {
  const token = parsed.options["session-token"] ?? env.AGENT_CANVAS_SESSION_CAPABILITY;
  if (!token || !/^[A-Za-z0-9_-]{20,256}$/.test(token)) {
    throw new Error(
      "This command requires the current agent session capability via AGENT_CANVAS_SESSION_CAPABILITY or --session-token.",
    );
  }
  return token;
}

async function callAgentToolViaMcp(
  baseUrl: URL,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const client = new Client({ name: "agent-canvas-cli", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp/agent-canvas", baseUrl), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const result = await client.callTool({ name, arguments: args });
    const textContent = toolText(result as { content?: unknown });
    if ("isError" in result && result.isError) {
      throw new Error(textContent ?? "Agent Canvas MCP command failed.");
    }
    const content = textContent;
    if (content === undefined) return result;
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replaceAll(token, "[redacted]"), { cause: error });
  } finally {
    await client.close().catch(() => undefined);
  }
}

function toolText(result: { content?: unknown }) {
  if (!Array.isArray(result.content)) return undefined;
  const text = result.content
    .filter(
      (item): item is { type: "text"; text: string } =>
        Boolean(item) &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string",
    )
    .map((item) => item.text)
    .join("\n");
  return text || undefined;
}

function commandFrom(argv: string[]): Command {
  const direct = `${argv[0]}.${argv[1]}`;
  const nested = `${argv[0]}.${argv[1]}.${argv[2]}`;
  const commands = new Set<Command>([
    "integrations.catalog",
    "integrations.inspect",
    "integrations.propose",
    "integrations.install-request",
    "integrations.install-status",
    "integrations.request",
    "integrations.status",
    "integrations.verify",
    "auth.requests.list",
    "auth.requests.cancel",
    "auth.fulfill",
    "sources.capture",
    "sources.refresh",
    "sources.request-write",
    "work.start",
    "work.continue",
    "work.rerun",
    "work.reproduce",
    "triggers.status",
    "triggers.diagnostics",
    "triggers.repair",
    "triggers.inspect",
    "triggers.check",
    "triggers.preview",
    "triggers.publish",
    "triggers.lifecycle",
    "triggers.test",
  ]);
  const candidate = argv[0] === "auth" && argv[1] === "requests" ? nested : direct;
  if (!commands.has(candidate as Command)) throw new Error(usage());
  return candidate as Command;
}

function usage() {
  return "Usage: agent-canvas <integrations|auth requests|sources|work|triggers> <command> [options]";
}

function controlHandoffUrl(value: string | undefined, requestId: string) {
  const url = new URL(value ?? "http://localhost:5173/");
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("The control handoff URL must be an explicit loopback HTTP URL.");
  }
  url.pathname = "/";
  url.search = "";
  url.searchParams.set("view", "sources");
  url.searchParams.set("authorizationRequestId", requestId);
  url.hash = "";
  return url.toString();
}

function inspectCatalog(snapshot: IntegrationCatalogResponse, id: string) {
  const exactDefinition = snapshot.definitions.find((record) => record.id === id);
  const exactInstance = snapshot.instances.find((record) => record.id === id);
  const exactPlan = snapshot.setupPlans.find((record) => record.id === id);
  if (!exactDefinition && !exactInstance && !exactPlan) {
    throw new Error(`Unknown integration definition, instance, or setup plan: ${id}`);
  }
  const definitionId =
    exactDefinition?.id ?? exactInstance?.definitionId ?? exactPlan?.definitionId ?? "";
  const definition = snapshot.definitions.find((record) => record.id === definitionId);
  const instances = snapshot.instances.filter(
    (record) =>
      record.definitionId === definitionId &&
      (!exactInstance || record.id === exactInstance.id) &&
      (!exactPlan ||
        (record.hostId === exactPlan.hostId && record.label === exactPlan.instanceLabel)),
  );
  const setupPlans = snapshot.setupPlans.filter(
    (record) =>
      record.definitionId === definitionId &&
      (!exactPlan || record.id === exactPlan.id) &&
      (!exactInstance ||
        (record.hostId === exactInstance.hostId && record.instanceLabel === exactInstance.label)),
  );
  return {
    hostId: snapshot.hostId,
    matchedAs: [
      ...(exactDefinition ? ["definition"] : []),
      ...(exactInstance ? ["instance"] : []),
      ...(exactPlan ? ["setup_plan"] : []),
    ],
    definition,
    instances,
    setupPlans,
  };
}

async function requiredJson(parsed: ParsedArgs, io: CliIo, message: string) {
  const raw = required(parsed.options.json, message);
  return parseSafeObject(raw === "-" ? await io.readStdin() : raw);
}

async function optionalJson(parsed: ParsedArgs, io: CliIo) {
  const raw = parsed.options.json;
  return raw ? parseSafeObject(raw === "-" ? await io.readStdin() : raw) : {};
}

function parseSafeObject(value: string) {
  const object = parseObject(value, "request");
  assertNoCredentialFields(object);
  return object;
}

function rejectPositionals(parsed: ParsedArgs) {
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected CLI argument: ${parsed.positionals[0]}`);
  }
}

function onlyPositional(parsed: ParsedArgs, message: string) {
  if (parsed.positionals.length === 0) throw new Error(message);
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected CLI argument: ${parsed.positionals[1]}`);
  }
  return parsed.positionals[0];
}

function rejectHost(hostId: string | undefined, operation: string) {
  if (hostId)
    throw new Error(`${operation} must run through the local daemon; --host is unsupported.`);
}

function normalizedDaemonUrl(value?: string) {
  const url = new URL(value ?? "http://127.0.0.1:43187");
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("The setup CLI accepts only an explicit loopback Agent Canvas daemon URL.");
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

function endpoint(baseUrl: URL, path: string, hostId?: string) {
  const url = new URL(path, baseUrl);
  if (hostId) url.searchParams.set("hostId", hostId);
  return url;
}

function jsonPost(value: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  };
}

async function requestJson(fetchImpl: typeof fetch, url: URL, init?: RequestInit) {
  const response = await fetchImpl(url, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `${response.status} ${response.statusText}`.trim();
    throw new Error(message);
  }
  return body;
}

function parseObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`The ${label} must be valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`The ${label} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function assertNoCredentialFields(value: unknown) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "authorization_scope_id") continue;
    if (/(?:password|secret|token|api[_-]?key|authorization|cookie)/i.test(key)) {
      throw new Error(
        `The Agent Canvas CLI does not accept credential field '${key}'. Request human authorization separately.`,
      );
    }
    assertNoCredentialFields(child);
  }
}

function required(value: string | undefined, message: string) {
  if (!value) throw new Error(message);
  return value;
}
