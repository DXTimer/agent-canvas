/**
 * Turn an assistant reply into something worth listening to.
 *
 * Assistant text is Markdown written for a reader with a screen: fences, link
 * URLs, bullet glyphs, emphasis asterisks. Fed verbatim to a speech synthesiser
 * every one of those is pronounced, and a reply with two code blocks in it
 * becomes unlistenable. Everything here is pure — same string in, same string
 * out — so the shaping is testable without a browser or a voice.
 */

/** Chrome truncates and stalls on very long utterances, and a queue of short
 * ones also makes Stop feel immediate: cancelling drops the rest of the queue
 * rather than waiting out one long sentence. ~220 characters is roughly ten
 * seconds of speech at the default rate. */
export const MAX_UTTERANCE_CHARS = 220;

const FENCED_CODE = /```([^\n]*)\n?([\s\S]*?)```/g;
const HORIZONTAL_RULE = /^\s*(?:[-*_]\s*){3,}$/;
const HTML_TAG =
  /<\/?(?:a|b|i|p|br|hr|em|ul|ol|li|h[1-6]|td|th|tr|img|pre|code|span|div|strong|table|details|summary|blockquote)(?:\s[^>]*)?\/?>/gi;
const TABLE_SEPARATOR_ROW = /^\|?[\s:|-]+\|?$/;

/**
 * A fenced block is announced, never read. The language, when the fence carries
 * one, is the useful half — "TypeScript code block" tells the listener what was
 * skipped and roughly why.
 */
function announceCodeBlock(info: string): string {
  const language = info.trim().split(/\s+/)[0] ?? "";
  return language ? `\n${language} code block.\n` : "\nCode block.\n";
}

function speakableTableRow(line: string): string {
  const cells = line
    .replace(/^\s*\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((cell) => cell.trim())
    .filter(Boolean);
  return cells.join(", ");
}

function stripInlineMarkup(line: string): string {
  return (
    line
      // Images before links: the image form is the link form with a leading `!`,
      // so matching links first would leave a stray bang to pronounce.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      // A link's URL is noise out loud; its text is the part that carries meaning.
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, "$1$2")
      // A bare URL read character by character is the single worst thing a
      // synthesiser does to a technical answer.
      .replace(/\bhttps?:\/\/\S+/gi, "link")
      // Only known HTML tags are stripped. A looser "anything in angle
      // brackets" rule ate `Array<T>` and `Promise<string>` out of prose about
      // types, which is most of what this app's replies are about.
      .replace(HTML_TAG, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Headings and list items have no terminal punctuation, so the synthesiser runs
 * them into the next line. A period restores the beat the layout was providing. */
function withTerminalPause(line: string): string {
  if (!line) return line;
  return /[.!?…:;,]$/.test(line) ? line : `${line}.`;
}

/**
 * `null` means "this line is not spoken at all"; `""` means "a blank line the
 * writer put there". The distinction matters: a dropped rule or table separator
 * must not leave behind a paragraph break that was never in the text.
 */
function speakableLine(rawLine: string): string | null {
  const line = rawLine.trim();
  if (!line) return "";
  if (HORIZONTAL_RULE.test(line)) return null;

  if (line.startsWith("|")) {
    if (TABLE_SEPARATOR_ROW.test(line)) return null;
    return withTerminalPause(stripInlineMarkup(speakableTableRow(line))) || null;
  }

  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  if (heading) return withTerminalPause(stripInlineMarkup(heading[1])) || null;

  const body = line
    .replace(/^>+\s?/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    // A `- [ ] item` checkbox survives the bullet strip as a bare `[ ]`.
    .replace(/^\[[ xX]\]\s+/, "");

  const spoken = stripInlineMarkup(body);
  if (!spoken) return null;
  // Only close a bullet or a heading; a plain prose line that genuinely ends
  // without punctuation is mid-sentence and should flow into the next line.
  return line === body ? spoken : withTerminalPause(spoken);
}

/**
 * Reduce one assistant message to plain spoken prose. Code blocks are announced
 * rather than read, inline markup is dropped, and paragraph breaks survive as
 * blank lines so `splitIntoUtterances` can still hear them.
 */
export function speakableText(text: string): string {
  if (!text) return "";
  const announced = text.replace(FENCED_CODE, (_match, info: string) => announceCodeBlock(info));
  return announced
    .split("\n")
    .map(speakableLine)
    .filter((line): line is string => line !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function packPieces(pieces: string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (!piece) continue;
    const candidate = current ? `${current} ${piece}` : piece;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) chunks.push(current);
    current = piece.length <= maxChars ? piece : "";
    if (!current) chunks.push(...hardSplit(piece, maxChars));
  }
  if (current) chunks.push(current);
  return chunks;
}

/** A single sentence longer than the cap — a pasted one-line log, usually. Break
 * on word boundaries, and only mid-word when one word alone exceeds the cap. */
function hardSplit(piece: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const word of piece.split(/\s+/)) {
    if (word.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let index = 0; index < word.length; index += maxChars) {
        chunks.push(word.slice(index, index + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) current = candidate;
    else {
      chunks.push(current);
      current = word;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Split spoken prose into utterance-sized chunks on sentence and paragraph
 * boundaries. Never splits mid-word unless a single word exceeds the cap.
 */
export function splitIntoUtterances(text: string, maxChars = MAX_UTTERANCE_CHARS): string[] {
  const prose = text.trim();
  if (!prose) return [];
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  // Paragraphs never merge across a blank line: the pause between them is
  // information the writer put there.
  for (const paragraph of prose.split(/\n{2,}/)) {
    const sentences = paragraph
      .split(/\n+/)
      .flatMap((line) => line.split(/(?<=[.!?…])\s+/))
      .map((sentence) => sentence.trim())
      .filter(Boolean);
    chunks.push(...packPieces(sentences, limit));
  }
  return chunks;
}

/** The one call the UI makes: message text in, ready-to-speak chunks out. */
export function utterancesForMessage(text: string, maxChars = MAX_UTTERANCE_CHARS): string[] {
  return splitIntoUtterances(speakableText(text), maxChars);
}
