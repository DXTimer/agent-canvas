const MAX_LAUNCH_ARGS_BYTES = 4 * 1024;
const MAX_LAUNCH_ARG_COUNT = 64;
const MAX_LAUNCH_ARG_BYTES = 1024;

/** Quote-aware argv parsing without invoking a shell. */
export function tokenizeCodexLaunchArgs(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value !== "string") throw new Error("Codex launchArgs must be a string.");
  if (Buffer.byteLength(value) > MAX_LAUNCH_ARGS_BYTES || value.includes("\0")) {
    throw new Error("Codex launchArgs are too large or contain invalid characters.");
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote) {
      if (character === quote) {
        quote = undefined;
        quoted = true;
      } else if (character === "\\" && quote === '"') {
        const next = value[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          current += next;
          index += 1;
        } else {
          current += character;
        }
      } else {
        current += character;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      quoted = true;
    } else if (/\s/u.test(character)) {
      if (current || quoted) {
        tokens.push(current);
        current = "";
        quoted = false;
      }
    } else if (character === "\\" && /\s/u.test(value[index + 1] ?? "")) {
      current += value[index + 1];
      index += 1;
    } else {
      current += character;
    }
  }
  if (quote) throw new Error("Codex launchArgs contain an unterminated quote.");
  if (current || quoted) tokens.push(current);
  if (tokens.length > MAX_LAUNCH_ARG_COUNT)
    throw new Error("Codex launchArgs contain too many arguments.");
  if (
    tokens.some((token) => Buffer.byteLength(token) > MAX_LAUNCH_ARG_BYTES || token.includes("\0"))
  ) {
    throw new Error("A Codex launch argument is too large or invalid.");
  }
  if (tokens[0] === "app-server") {
    throw new Error("Codex launchArgs must not repeat the app-server subcommand.");
  }
  return tokens;
}

export function codexAppServerArgs(config: Record<string, unknown>): string[] {
  return ["app-server", ...tokenizeCodexLaunchArgs(config.launchArgs)];
}
