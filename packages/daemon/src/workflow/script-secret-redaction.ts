/** Retain enough bytes to redact a credential split across process output chunks. */
export function createScriptSecretRedactor(values: string[]) {
  const secrets = values
    .filter(Boolean)
    .map((value) => Buffer.from(value))
    .sort((a, b) => b.length - a.length);
  const retained = Math.max(0, ...secrets.map((secret) => secret.length - 1));
  const pending = new Map<string, Buffer>();
  return (stream: string, bytes: Uint8Array, final = false): Buffer => {
    const source = Buffer.concat([pending.get(stream) ?? Buffer.alloc(0), bytes]);
    const limit = final ? source.length : Math.max(0, source.length - retained);
    const output: Buffer[] = [];
    let offset = 0;
    let plainStart = 0;
    while (offset < limit) {
      const secret = secrets.find((value) =>
        source.subarray(offset, offset + value.length).equals(value),
      );
      if (!secret) {
        offset++;
        continue;
      }
      output.push(source.subarray(plainStart, offset), Buffer.from("[REDACTED]"));
      offset += secret.length;
      plainStart = offset;
    }
    output.push(source.subarray(plainStart, offset));
    pending.set(stream, source.subarray(offset));
    return Buffer.concat(output);
  };
}
