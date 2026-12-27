type WorkTarget = { id: string; sessionId: string; title: string };
const controlIntent =
  /^\s*(?:(?:please|can you|could you|would you|i want you to|i need you to)\s+)?(?:follow[ -]?up|stop|cancel|pause|continue|resume|send|ask|tell|change|fix|update|retry|take over|select|work on)\b/i;
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const named = (clause: string, target: WorkTarget, counts: ReadonlyMap<string, number>) =>
  new RegExp(`(?<![\\w-])(?:${escape(target.id)}|${escape(target.sessionId)})(?![\\w-])`).test(
    clause,
  ) ||
  (target.title.length >= 3 &&
    counts.get(target.title.toLocaleLowerCase()) === 1 &&
    new RegExp(`(?<!\\w)${escape(target.title)}(?!\\w)`, "i").test(clause));

// Human text can identify control targets, but observation and inspection do
// not create authority. Deliberately require a control verb in the same clause
// or the explicit selection marker emitted by the human composer.
export function humanControlTargets(
  text: string,
  work: WorkTarget[],
  titleCounts?: ReadonlyMap<string, number>,
): string[] {
  const counts =
    titleCounts ??
    work.reduce((counts, item) => {
      const title = item.title.toLocaleLowerCase();
      counts.set(title, (counts.get(title) ?? 0) + 1);
      return counts;
    }, new Map<string, number>());
  const clauses = text
    .replace(/```[^]*?(?:```|$)|~~~[^]*?(?:~~~|$)/g, "")
    .split(/(?:[.!?;\n]|\b(?:and|but|then)\b)/i);
  return work
    .filter((target) =>
      clauses.some(
        (clause) =>
          (/^\s*\[Human-selected work:/.test(clause) || controlIntent.test(clause)) &&
          named(clause, target, counts),
      ),
    )
    .map((target) => target.sessionId);
}
