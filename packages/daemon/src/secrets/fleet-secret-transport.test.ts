import { expect, test } from "bun:test";
import type { IncomingMessage } from "node:http";
import {
  assertConfidentialFleetRequest,
  confidentialFleetAddress,
  type TailnetStatus,
} from "./fleet-secret-transport";

const tailnet: TailnetStatus = {
  BackendState: "Running",
  Self: { TailscaleIPs: ["100.70.0.1"] },
  Peer: {
    peer: { DNSName: "host.example.ts.net.", TailscaleIPs: ["100.70.0.2", "fd7a:115c:a1e0::2"] },
  },
};
test("accepts HTTPS and literal loopback without a tailnet lookup", async () => {
  const noLookup = async () => {
    throw new Error("Unexpected lookup");
  };
  expect(await confidentialFleetAddress("https://secure.example:4127", noLookup)).toBe(
    "https://secure.example:4127",
  );
  expect(await confidentialFleetAddress("http://127.0.0.1:4127", noLookup)).toBe(
    "http://127.0.0.1:4127",
  );
  expect(await confidentialFleetAddress("http://[::1]:4127", noLookup)).toBe("http://[::1]:4127");
});
test("pins a live tailnet DNS peer to its numeric address", async () => {
  expect(
    await confidentialFleetAddress("http://host.example.ts.net:4127", async () => tailnet),
  ).toBe("http://100.70.0.2:4127");
  expect(await confidentialFleetAddress("http://100.70.0.2:4127", async () => tailnet)).toBe(
    "http://100.70.0.2:4127",
  );
});
test("refuses plaintext LAN, fake CGNAT, credential URLs, paths and stopped tailnets", async () => {
  for (const address of [
    "http://192.168.1.1:4127",
    "http://100.80.0.9:4127",
    "http://localhost:4127",
    "https://user:password@example.com",
    "https://example.com/path",
  ])
    await expect(confidentialFleetAddress(address, async () => tailnet)).rejects.toThrow();
  await expect(
    confidentialFleetAddress("http://100.70.0.2", async () => ({
      ...tailnet,
      BackendState: "Stopped",
    })),
  ).rejects.toThrow("not connected");
});
test("receiver requires peer remote IP AND local tailnet interface; labels/headers cannot substitute", async () => {
  const request = (localAddress: string, remoteAddress: string) =>
    ({ socket: { localAddress, remoteAddress } }) as IncomingMessage;
  await assertConfidentialFleetRequest(
    request("100.70.0.1", "::ffff:100.70.0.2"),
    async () => tailnet,
  );
  await expect(
    assertConfidentialFleetRequest(request("192.168.1.1", "100.70.0.2"), async () => tailnet),
  ).rejects.toThrow("verified Tailscale");
  await expect(
    assertConfidentialFleetRequest(request("100.70.0.1", "192.168.1.1"), async () => tailnet),
  ).rejects.toThrow("verified Tailscale");
});
