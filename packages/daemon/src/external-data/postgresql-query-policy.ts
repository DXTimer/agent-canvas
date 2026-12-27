export function assertReadOnlyQuery(input: string) {
  const query = input.trim();
  if (!query) throw new Error("PostgreSQL query is required.");
  const code = sqlCodeOnly(query);
  const semicolons = [...code.matchAll(/;/g)].map((match) => match.index ?? 0);
  if (semicolons.length > 1 || (semicolons.length === 1 && code.slice(semicolons[0] + 1).trim())) {
    throw new Error("PostgreSQL captures accept exactly one statement.");
  }
  const withoutTerminator =
    semicolons.length === 1
      ? `${query.slice(0, semicolons[0])}${query.slice(semicolons[0] + 1)}`.trim()
      : query;
  const firstKeyword = sqlCodeOnly(withoutTerminator)
    .trim()
    .match(/^([a-z]+)/i)?.[1]
    ?.toLowerCase();
  if (firstKeyword !== "select" && firstKeyword !== "with") {
    throw new Error("PostgreSQL captures accept SELECT or WITH queries only.");
  }
  if (/\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b/i.test(code)) {
    throw new Error("PostgreSQL capture queries cannot acquire row locks.");
  }
  if (/\bselect\s+.+\binto\b/is.test(code)) {
    throw new Error("PostgreSQL SELECT INTO is not allowed.");
  }
  if (
    /\b(?:insert|update|delete|merge|call|copy|create|alter|drop|truncate|grant|revoke|vacuum|refresh)\b/i.test(
      code,
    )
  ) {
    throw new Error(
      "PostgreSQL capture queries cannot contain mutation or administration commands.",
    );
  }
  return withoutTerminator;
}

export function sqlCodeOnly(query: string) {
  let output = "";
  let index = 0;
  while (index < query.length) {
    const char = query[index];
    const next = query[index + 1];
    if (char === "-" && next === "-") {
      const end = query.indexOf("\n", index + 2);
      output += " ".repeat((end === -1 ? query.length : end) - index);
      index = end === -1 ? query.length : end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = query.indexOf("*/", index + 2);
      if (end === -1) throw new Error("Unterminated PostgreSQL block comment.");
      output += " ".repeat(end + 2 - index);
      index = end + 2;
      continue;
    }
    if (char === "'") {
      let cursor = index + 1;
      while (cursor < query.length) {
        if (query[cursor] === "'" && query[cursor + 1] === "'") cursor += 2;
        else if (query[cursor] === "'") break;
        else cursor += 1;
      }
      if (cursor >= query.length) throw new Error("Unterminated PostgreSQL string literal.");
      output += " ".repeat(cursor + 1 - index);
      index = cursor + 1;
      continue;
    }
    if (char === '"') {
      let cursor = index + 1;
      while (cursor < query.length) {
        if (query[cursor] === '"' && query[cursor + 1] === '"') cursor += 2;
        else if (query[cursor] === '"') break;
        else cursor += 1;
      }
      if (cursor >= query.length) throw new Error("Unterminated PostgreSQL identifier.");
      output += " ".repeat(cursor + 1 - index);
      index = cursor + 1;
      continue;
    }
    if (char === "$") {
      const tag = query.slice(index).match(/^\$[a-zA-Z0-9_]*\$/)?.[0];
      if (tag) {
        const end = query.indexOf(tag, index + tag.length);
        if (end === -1) throw new Error("Unterminated PostgreSQL dollar-quoted string.");
        output += " ".repeat(end + tag.length - index);
        index = end + tag.length;
        continue;
      }
    }
    output += char;
    index += 1;
  }
  return output;
}
