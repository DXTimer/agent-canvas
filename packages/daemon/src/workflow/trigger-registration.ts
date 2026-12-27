import { canonicalWorkflowJson, type WorkflowTriggerSetup } from "@agent-canvas/shared";

type Registration = WorkflowTriggerSetup["registration"];
export type RegistrationAuthority = { urlPrefix: string; token: string };

const segments = (pointer: string) =>
  pointer
    .slice(1)
    .split("/")
    .map((part) => {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!key || ["__proto__", "prototype", "constructor"].includes(key))
        throw new Error("Invalid registration field path.");
      return key;
    });
function read(value: unknown, pointer: string): unknown {
  return segments(pointer).reduce<unknown>(
    (node, key) =>
      node && typeof node === "object" && Object.hasOwn(node, key)
        ? (node as Record<string, unknown>)[key]
        : undefined,
    value,
  );
}
export const registrationExpectsEnabled = (registration: Registration) =>
  read(registration.body, registration.enabledPointer) === true;
function write(value: Record<string, unknown>, pointer: string, replacement: unknown) {
  const keys = segments(pointer);
  let node = value;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== "object" || Array.isArray(node[key])) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[keys.at(-1)!] = replacement;
}
function matches(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected))
    return (
      !!actual &&
      typeof actual === "object" &&
      Object.entries(expected).every(([key, value]) =>
        matches((actual as Record<string, unknown>)[key], value),
      )
    );
  return actual !== undefined && canonicalWorkflowJson(actual) === canonicalWorkflowJson(expected);
}

/** Reconcile a provider's REST webhook collection using its existing authorized connection. */
export function createTriggerRegistration(input: {
  authorize: (bindingId: string, integrationId: string) => Promise<RegistrationAuthority>;
  fetchImpl?: typeof fetch;
}) {
  return async (
    registration: Registration,
    integrationId: string,
    secret: string,
    expectedCallback: string,
    verifyOnly = false,
  ) => {
    const authority = await input.authorize(registration.bindingId, integrationId);
    const allowed = new URL(authority.urlPrefix);
    const assertUrl = (raw: string) => {
      const url = new URL(raw);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash ||
        url.origin !== allowed.origin ||
        (url.pathname !== allowed.pathname &&
          !url.pathname.startsWith(allowed.pathname.replace(/\/$/, "") + "/"))
      )
        throw new Error(
          "Webhook registration is outside the connected account's authorized resource.",
        );
      return url;
    };
    const collection = assertUrl(registration.collectionUrl);
    if (collection.pathname !== allowed.pathname)
      throw new Error(
        "Webhook registration is outside the connected account's authorized collection.",
      );
    if (collection.search)
      throw new Error("Use the webhook collection URL without query parameters.");
    const callback = read(registration.body, registration.callbackPointer);
    if (typeof callback !== "string" || new URL(callback).protocol !== "https:")
      throw new Error("Configure a public HTTPS webhook callback.");
    if (callback !== expectedCallback)
      throw new Error(
        "The provider callback must point to this event source's configured Herald endpoint.",
      );
    if (read(registration.body, registration.secretPointer) !== undefined)
      throw new Error("Webhook signing secrets must come from the credential broker.");
    const request = async (raw: string, method: string, body?: unknown) => {
      const url = assertUrl(raw);
      const suffix = url.pathname.slice(collection.pathname.length);
      if (suffix && !/^\/[A-Za-z0-9_-]{1,256}$/.test(suffix))
        throw new Error("Invalid provider webhook resource identity.");
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      if (encoded && Buffer.byteLength(encoded) > 64 * 1024)
        throw new Error("Webhook registration request is too large.");
      const response = await (input.fetchImpl ?? fetch)(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${authority.token}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        ...(encoded === undefined ? {} : { body: encoded }),
      });
      if (!response.ok)
        throw new Error(
          `Provider webhook ${method} failed (HTTP ${response.status}). Check the connection's webhook permission.`,
        );
      if (Number(response.headers.get("content-length")) > 1024 * 1024)
        throw new Error("Provider webhook response is too large.");
      const reader = response.body!.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const result = await reader.read();
          if (result.done) break;
          size += result.value.length;
          if (size > 1024 * 1024) throw new Error("Provider webhook response is too large.");
          chunks.push(result.value);
        }
      } finally {
        await reader.cancel();
      }
      return {
        value: JSON.parse(Buffer.concat(chunks).toString()),
        next: response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1],
      };
    };
    const existing: unknown[] = [];
    let page: string | undefined = collection.href;
    for (let count = 0; page && count < 20; count++) {
      const { value, next } = await request(page, "GET");
      if (!Array.isArray(value)) throw new Error("The webhook collection did not return a list.");
      existing.push(
        ...value.filter((record) => read(record, registration.callbackPointer) === callback),
      );
      page = next;
    }
    if (page)
      throw new Error("Webhook discovery exceeded its page limit; registration was not changed.");
    if (existing.length > 1)
      throw new Error(
        "Multiple provider webhooks use this callback. Resolve the duplicate registrations before activation.",
      );
    let record = existing[0];
    if (verifyOnly && !record)
      throw new Error("The provider webhook is missing. Prepare the trigger again.");
    const body = structuredClone(registration.body);
    write(body, registration.secretPointer, secret);
    if (!verifyOnly) {
      // Updating an existing match also reconciles an uncertain prior create and signing secret.
      const id = record && read(record, registration.idPointer);
      if (record && typeof id !== "number" && typeof id !== "string")
        throw new Error("The existing webhook has no stable provider identity.");
      record = (
        await request(
          record ? `${collection.href}/${encodeURIComponent(String(id))}` : collection.href,
          record ? "PATCH" : "POST",
          body,
        )
      ).value;
    }
    const id = read(record, registration.idPointer);
    if (typeof id !== "number" && typeof id !== "string")
      throw new Error("The provider did not return a webhook identity.");
    const verified = (await request(`${collection.href}/${encodeURIComponent(String(id))}`, "GET"))
      .value;
    if (!matches(verified, registration.body))
      throw new Error(
        "The provider webhook does not match the requested configuration. Prepare it again.",
      );
    return { id: String(id), callback };
  };
}
