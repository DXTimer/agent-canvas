/**
 * Brand marks for the harnesses a session can run on.
 *
 * The composer, the profile picker, and the session header all used to spell
 * "Claude" / "Codex" out in text next to a generic robot glyph. The vendors'
 * own app icons carry that identity in a fraction of the width and are read
 * faster than a word is, which frees the label next to them to say the thing
 * the brand name never did — which transport this profile actually runs.
 *
 * Both marks are drawn as their app-icon square (24x24, r=4.496 — Codex's own
 * corner radius) so they sit at identical optical weight beside each other and
 * beside the lucide glyphs sharing their row. Brand colors are hardcoded rather
 * than tokenized: these are other companies' marks, not our palette, and they
 * must not drift with our theme.
 */
import { useId, type ComponentType, type SVGProps } from "react";
import type { RuntimeAdapter } from "@agent-canvas/shared";

export type ProviderMark = ComponentType<SVGProps<SVGSVGElement>>;

const SQUARE_RADIUS = 4.496;

export function ClaudeMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" {...props}>
      <rect width="24" height="24" rx={SQUARE_RADIUS} fill="#FAF9F5" />
      {/* Claude's starburst, drawn on a 100x100 grid, inset to 3..21 so it
          occupies the same share of the square as the Codex blob does. */}
      <g transform="translate(3.6 3.6) scale(0.168)" fill="#D97757">
        <path d="m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z" />
      </g>
    </svg>
  );
}

export function CodexMark(props: SVGProps<SVGSVGElement>) {
  // The gradient is referenced by id, so every rendered instance needs its own
  // or the first one on the page silently wins for all of them.
  const gradientId = useId();
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" {...props}>
      <path
        d="M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z"
        fill="#fff"
      />
      <path
        d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"
        fill={`url(#${gradientId})`}
      />
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={gradientId}
          x1="12"
          x2="12"
          y1="3"
          y2="21"
        >
          <stop stopColor="#B1A7FF" />
          <stop offset=".5" stopColor="#7A9DFF" />
          <stop offset="1" stopColor="#3941FF" />
        </linearGradient>
      </defs>
    </svg>
  );
}

const MARKS: Partial<Record<RuntimeAdapter, ProviderMark>> = {
  "claude-code": ClaudeMark,
  "codex-cli": CodexMark,
};

/**
 * The brand mark for a driver kind, or undefined for a kind we have no mark for
 * (mock harnesses, future drivers) — callers fall back to a generic glyph so an
 * unbranded provider never renders as a blank slot.
 */
export function providerMarkForKind(kind: string | undefined): ProviderMark | undefined {
  return kind ? MARKS[kind as RuntimeAdapter] : undefined;
}

/**
 * Chrome's mark for the composer's browser-access toggle. A generic globe read
 * as "internet access", which is not what the toggle grants: it hands the agent
 * the connected Chrome. Built geometrically (three sectors bounded by lines
 * tangent to the inner ring, rotated 120° apart) in Google's brand colors,
 * hardcoded for the same reason as the harness marks above.
 */
export function ChromeMark(props: SVGProps<SVGSVGElement>) {
  const sector = "M24 14H43.596A22 22 0 0 0 5.542 12.029L15.34 29Z";
  return (
    <svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" {...props}>
      <path d={sector} fill="#DB4437" />
      <path d={sector} fill="#F4B400" transform="rotate(120 24 24)" />
      <path d={sector} fill="#0F9D58" transform="rotate(240 24 24)" />
      <circle cx="24" cy="24" r="10" fill="#fff" />
      <circle cx="24" cy="24" r="8" fill="#4285F4" />
    </svg>
  );
}
