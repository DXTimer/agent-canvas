import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { InfisicalHostRuntime, type InfisicalHostConnection } from "./infisical-host-runtime";
import { findEnvironmentProject, ProjectEnvironmentResolver } from "./project-environments";
import { InfisicalManagement, type HostProjectAccess } from "./infisical-management";
import { installInfisicalCli } from "./infisical-cli-install";
import {
  enableProjectEnvironments,
  projectEnvironmentEnrollment,
} from "./project-environment-enrollment";

export async function runSecretsCli(argv: string[]): Promise<number | undefined> {
  if (argv[0] !== "secrets" && argv[0] !== "env") return undefined;
  try {
    const boundary = argv.indexOf("--");
    const args = boundary < 0 ? argv : argv.slice(0, boundary);
    const command = boundary < 0 ? [] : argv.slice(boundary + 1);
    const options = new Map<string, string>();
    const positional: string[] = [];
    for (let i = 2; i < args.length; i++) {
      if (args[i].startsWith("--")) {
        const name = args[i].slice(2);
        if (["operator", "adopt", "initialize-projects", "install-cli"].includes(name))
          options.set(name, "true");
        else {
          if (!args[i + 1] || args[i + 1].startsWith("--"))
            throw new Error(`Missing --${name} value.`);
          options.set(name, args[++i]);
        }
      } else positional.push(args[i]);
    }
    const runtime = new InfisicalHostRuntime();
    const connection = options.get("connection") ?? "default";
    let result: unknown;
    if (argv[0] === "secrets") {
      switch (argv[1]) {
        case "setup": {
          if (options.has("install-cli")) {
            result = await installInfisicalCli(runtime.directory);
            break;
          }
          if (options.has("initialize-projects")) {
            result = await new InfisicalManagement(runtime, connection).initializeProjects();
            break;
          }
          if (options.has("enroll-host")) {
            result = await new InfisicalManagement(runtime, connection).enrollLocalHost(
              options.get("enroll-host")!,
              options.get("reuse-identity"),
            );
            break;
          }
          let config: InfisicalHostConnection;
          if (options.has("from-env")) {
            const env = parseEnv(await readFile(resolve(options.get("from-env")!), "utf8"));
            if (!env.INFISICAL_CLIENT_ID || !env.INFISICAL_CLIENT_SECRET)
              throw new Error("The selected file does not contain machine identity credentials.");
            config = {
              siteUrl: env.INFISICAL_DOMAIN ?? "https://app.infisical.com",
              clientId: env.INFISICAL_CLIENT_ID,
              clientSecret: env.INFISICAL_CLIENT_SECRET,
              platformProjectId: options.get("platform-project"),
            };
          } else {
            const input = options.has("json-file")
              ? await readFile(resolve(options.get("json-file")!), "utf8")
              : await new Response(Bun.stdin.stream()).text();
            config = JSON.parse(input);
          }
          const operator = options.has("operator");
          await runtime.configure(connection, config, operator);
          await runtime.accessToken(connection, operator);
          result = { configured: true, connection, operator };
          break;
        }
        case "status":
          result = await runtime.status(connection);
          break;
        case "identities":
          result = options.has("identity")
            ? await new InfisicalManagement(runtime, connection).identityAccess(
                options.get("identity")!,
              )
            : await new InfisicalManagement(runtime, connection).reusableIdentities();
          break;
        case "refresh":
          result = await runtime.refresh(connection);
          break;
        case "grant":
        case "revoke": {
          const projectId = options.get("project");
          const identityId = options.get("identity");
          if (!projectId || !identityId)
            throw new Error(
              "Grant/revoke requires explicit --project and --identity IDs. Grants cover the whole project.",
            );
          const management = new InfisicalManagement(runtime, connection);
          if (argv[1] === "grant")
            result = await management.grantProjectAccess(
              identityId,
              projectId,
              (options.get("role") ?? "viewer") as HostProjectAccess,
            );
          else {
            await management.revokeProjectAccess(identityId, projectId);
            result = {
              identityId,
              projectId,
              revoked: true,
              propagation: "pending-provider-enforcement",
            };
          }
          break;
        }
        default:
          throw new Error(
            "Usage: agent-canvas secrets setup|status|refresh|identities|grant|revoke [--connection NAME]. Setup enrollment: --enroll-host NAME [--reuse-identity ID]. Inspect inherited permissions: identities --identity ID. Shared identity grant/revoke affects all its clients.",
          );
      }
    } else {
      const cwd = options.get("project") ?? process.cwd();
      if (argv[1] === "status") {
        process.stdout.write(
          `${JSON.stringify(await projectEnvironmentEnrollment(cwd), null, 2)}\n`,
        );
        return 0;
      }
      const root = await findEnvironmentProject(cwd);
      const resolver = new ProjectEnvironmentResolver(runtime);
      if (argv[1] === "enable") {
        result = await enableProjectEnvironments(root);
      } else if (argv[1] === "import") {
        const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
        result = await resolver.importKeys(root, input, options.has("operator"));
      } else {
        const name = positional[0];
        if (!name) throw new Error("An explicit environment name is required.");
        switch (argv[1]) {
          case "inspect":
            result = await resolver.inspect(root, name);
            break;
          case "render":
            result = await resolver.render(root, name, options.get("target"), options.has("adopt"));
            break;
          case "run":
            return await resolver.run(root, name, options.get("target"), command);
          default:
            throw new Error(
              "Usage: agent-canvas env enable|status|import, or env inspect|render|run ENV [--target NAME] [-- command]",
            );
        }
      }
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    // Only our redacted errors are surfaced; JSON parse errors can include secret input.
    process.stderr.write(
      `${error instanceof SyntaxError ? "Invalid JSON input." : error instanceof Error ? error.message : "Secret operation failed."}\n`,
    );
    return 1;
  }
}
