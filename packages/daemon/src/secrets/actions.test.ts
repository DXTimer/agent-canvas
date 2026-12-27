import { expect, test } from "bun:test";
import { createSecretActions } from "./actions";
import type { LocalSecretsService } from "./local-secrets-service";
test("secret actions keep redacted inventory but expose no transfer or file CRUD", async () => {
  const inventory = { sources: [], keys: [] };
  const actions = createSecretActions({
    localHostId: "local",
    localSecrets: { snapshot: () => ({ secrets: inventory }) } as unknown as LocalSecretsService,
    pairedRemoteHosts: () => [],
    fetchSignedJson: async () => {
      throw Error("Unexpected remote call");
    },
    markHostFetchFailed: () => {},
  });
  expect(await actions.fleetSecrets()).toMatchObject(inventory);
  expect(Object.keys(actions).sort()).toEqual(
    [
      "fleetSecrets",
      "ignoreSecretSource",
      "localSecretsSnapshot",
      "scanLocalDeploymentSecrets",
    ].sort(),
  );
});
