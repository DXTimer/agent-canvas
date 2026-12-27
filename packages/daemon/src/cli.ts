import { runIntegrationSetupCli } from "./integrations/setup-cli";
import { runSecretsCli } from "./secrets/cli";
import { runAutomationsCli } from "./automations/cli";
import { runDeploymentCli } from "./deployment/cli";

const exitCode =
  (await runDeploymentCli(Bun.argv.slice(2))) ??
  (await runAutomationsCli(Bun.argv.slice(2))) ??
  (await runSecretsCli(Bun.argv.slice(2))) ??
  (await runIntegrationSetupCli({
    argv: Bun.argv.slice(2),
    io: {
      stdout: (value) => process.stdout.write(value),
      stderr: (value) => process.stderr.write(value),
      readStdin: () => new Response(Bun.stdin.stream()).text(),
    },
  }));

process.exit(exitCode);
