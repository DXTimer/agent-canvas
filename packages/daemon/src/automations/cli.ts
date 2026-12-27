import { readFile } from "node:fs/promises";

const usage = `Usage: agent-canvas automations <list|get|create|edit|pause|resume|complete|delete|run|history> [id]
  --daemon http://127.0.0.1:43187   --host <owning-host-id>
  create/edit: --file <definition.json> or --json <JSON> (use - for stdin)
  edit: --revision <expected-revision>
Definitions contain name, prompt, target and schedule; prechecks and limits are optional.
Example heartbeat target: {"kind":"heartbeat","sessionId":"..."}
Example interval: {"kind":"interval","everyMs":3600000}
`;

export async function runAutomationsCli(
  argv: string[],
  options: {
    fetch?: typeof fetch;
    env?: Record<string, string | undefined>;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    stdin?: () => Promise<string>;
  } = {},
): Promise<number | undefined> {
  if (argv[0] !== "automations") return undefined;
  const stdout =
    options.stdout ??
    ((text) => {
      process.stdout.write(text);
    });
  const stderr =
    options.stderr ??
    ((text) => {
      process.stderr.write(text);
    });
  try {
    const args = argv.slice(1);
    const command = args.shift();
    if (!command || command === "help" || command === "--help") {
      stdout(usage);
      return 0;
    }
    const flags: Record<string, string> = {};
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const value = args[i]!;
      if (!value.startsWith("--")) positionals.push(value);
      else {
        if (
          !["--daemon", "--host", "--file", "--json", "--revision"].includes(value) ||
          !args[i + 1]
        )
          throw new Error(`Invalid option: ${value}`);
        flags[value.slice(2)] = args[++i]!;
      }
    }
    const known = [
      "list",
      "get",
      "create",
      "edit",
      "pause",
      "resume",
      "complete",
      "delete",
      "run",
      "history",
    ];
    if (!known.includes(command)) throw new Error(usage);
    if (positionals.length !== (["list", "create"].includes(command) ? 0 : 1))
      throw new Error("This command requires exactly one automation id, except list and create.");
    const base = new URL(
      flags.daemon ??
        (options.env ?? process.env).AGENT_CANVAS_DAEMON_URL ??
        "http://127.0.0.1:43187",
    );
    if (
      base.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(base.hostname) ||
      base.username ||
      base.password
    )
      throw new Error("Use the explicit loopback daemon URL; select connected hosts with --host.");
    let body: Record<string, unknown> | undefined;
    if (command === "create" || command === "edit") {
      if (!!flags.file === !!flags.json)
        throw new Error("Provide exactly one of --file or --json.");
      const source = flags.file ?? flags.json!;
      const raw =
        source === "-"
          ? await (options.stdin ?? (() => new Response(Bun.stdin.stream()).text()))()
          : flags.file
            ? await readFile(source, "utf8")
            : source;
      body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new Error("Definition must be a JSON object.");
      if (flags.revision) {
        const revision = Number(flags.revision);
        if (!Number.isSafeInteger(revision) || revision < 1)
          throw new Error("Invalid expected revision.");
        body.expectedRevision = revision;
      }
    } else if (flags.file || flags.json || flags.revision)
      throw new Error("JSON and revision options apply only to create/edit.");
    const id = positionals[0];
    const operation =
      command === "history"
        ? "runs"
        : ["pause", "resume", "complete", "run"].includes(command)
          ? command
          : undefined;
    const url = new URL(
      `/api/automations${id ? `/${encodeURIComponent(id)}` : ""}${operation ? `/${operation}` : ""}`,
      base,
    );
    if (flags.host) url.searchParams.set("hostId", flags.host);
    const method =
      command === "delete"
        ? "DELETE"
        : command === "edit"
          ? "PUT"
          : ["list", "get", "history"].includes(command)
            ? "GET"
            : "POST";
    const response = await (options.fetch ?? fetch)(url, {
      method,
      ...(method === "POST" || method === "PUT"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }
        : {}),
    });
    const payload = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(payload.error ?? `Daemon returned ${response.status}.`);
    stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
