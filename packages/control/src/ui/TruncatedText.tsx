import type { CSSProperties, ComponentProps, FC } from "react";

import { Heading, Text } from "@astryxdesign/core/Text";

/**
 * CSS-only truncation for the hot lists.
 *
 * `@astryxdesign/core`'s `Text`/`Heading` implement `maxLines` on top of
 * `useTruncation()`, which measures geometry (`scrollWidth`/`offsetWidth` for a
 * single line, `Range.getBoundingClientRect()` for multiple) through the shared
 * ResizeObserver helper. Two details in the vendored source make that
 * pathological when hundreds of instances are on screen:
 *
 *  1. `Text.tsx` builds its ref with `mergeRefs(...)`, which returns a fresh
 *     arrow function on every render, so React detaches and re-attaches the
 *     callback ref on every re-render.
 *  2. `observeResize()` invokes the callback synchronously at registration
 *     ("fire once immediately so callers get an initial measurement").
 *
 * Together every re-render re-registers and re-measures synchronously inside
 * React's commit phase, right after React's DOM writes — a forced synchronous
 * layout per instance.
 *
 * These wrappers render the same components *without* `maxLines` and reproduce
 * the clipping with inline style instead. Inline style is deliberate: the base
 * components style themselves with StyleX atomic classes, so a class of ours
 * would race them on `display` by stylesheet order, whereas an inline
 * declaration wins the cascade deterministically.
 *
 * What is given up: the `title` attribute the base components set *when they
 * detect* truncation, and the lazily-loaded hover tooltip. Call sites pass
 * `title` unconditionally instead, which costs no measurement. Accessibility is
 * unaffected — CSS ellipsis is visual clipping only; the full text remains in
 * the DOM and in the accessibility tree.
 */

/** Word-break modes, matching the base components' `wordBreak` prop. */
export type TruncationWordBreak = "break-all" | "break-word";

/**
 * Inline style reproducing the base components' truncation styles.
 *
 * Mirrors `text.stylex.ts`'s `truncationStyles` + `wordBreakStyles`, including
 * their defaults (`break-all` for a single line, `break-word` beyond that), so
 * the rendered result is visually identical to `maxLines`.
 */
export function truncationStyle(
  maxLines: number,
  wordBreak: TruncationWordBreak = maxLines === 1 ? "break-all" : "break-word",
): CSSProperties {
  const wordBreakStyle: CSSProperties =
    wordBreak === "break-all"
      ? { wordBreak: "break-all" }
      : { wordBreak: "normal", overflowWrap: "break-word" };

  // The base components treat maxLines={0} as "no truncation" (Text.tsx:229 defaults it
  // to 0). Falling through to the multi-line branch would emit `-webkit-line-clamp: 0`
  // and hide the text entirely, so a call site migrating an expression like
  // maxLines={someCount} would silently blank its content. Match the base contract.
  if (maxLines <= 0) return { ...wordBreakStyle };

  if (maxLines === 1) {
    return {
      display: "block",
      overflow: "hidden",
      whiteSpace: "nowrap",
      textOverflow: "ellipsis",
      // NOT a copy of astryx's truncationStyles — this is the one addition, and it
      // does change layout. A flex item's default `min-width: auto` resolves under
      // `white-space: nowrap` to the full string, so without this the text demands
      // its full width and squeezes its siblings instead of ellipsizing. The migrated
      // call sites are direct HStack children, NOT wrapped in StackItem (which sets
      // min-width: 0 for its own children, stackItem.stylex.ts:24) — so nothing else
      // supplies it here. Net effect: a long session name now shrinks to `…` and
      // yields space to the fork icon / relocation token beside it, where before it
      // pushed them. That is the intended behaviour of truncation, but it IS a
      // rendering change from the pre-migration list; drop this line to restore the
      // old squeeze-and-overflow behaviour.
      minWidth: 0,
      ...wordBreakStyle,
    };
  }

  return {
    display: "-webkit-box",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: maxLines,
    overflow: "hidden",
    ...wordBreakStyle,
  };
}

type BaseTextProps = ComponentProps<typeof Text>;
type BaseHeadingProps = ComponentProps<typeof Heading>;

/**
 * Astryx's `BaseProps` omits `title` ("components that genuinely need an
 * omitted prop can declare it explicitly"), but both components spread their
 * remaining props onto the rendered element, so `title` reaches the DOM. These
 * aliases re-declare it; nothing else about the components changes.
 */
type WithTitle<P> = P & { title?: string };
const TitledText = Text as FC<WithTitle<BaseTextProps>>;
const TitledHeading = Heading as FC<WithTitle<BaseHeadingProps>>;

export type TruncatedTextProps = Omit<
  WithTitle<BaseTextProps>,
  "maxLines" | "hasTruncateTooltip" | "wordBreak"
> & {
  /** Lines to clamp to. Must be >= 1; there is no "no truncation" mode here. */
  maxLines: number;
  wordBreak?: TruncationWordBreak;
};

export function TruncatedText({ maxLines, wordBreak, style, ...props }: TruncatedTextProps) {
  return <TitledText {...props} style={{ ...truncationStyle(maxLines, wordBreak), ...style }} />;
}

TruncatedText.displayName = "TruncatedText";

export type TruncatedHeadingProps = Omit<
  WithTitle<BaseHeadingProps>,
  "maxLines" | "hasTruncateTooltip" | "wordBreak"
> & {
  /** Lines to clamp to. Must be >= 1; there is no "no truncation" mode here. */
  maxLines: number;
  wordBreak?: TruncationWordBreak;
};

export function TruncatedHeading({ maxLines, wordBreak, style, ...props }: TruncatedHeadingProps) {
  return <TitledHeading {...props} style={{ ...truncationStyle(maxLines, wordBreak), ...style }} />;
}

TruncatedHeading.displayName = "TruncatedHeading";
