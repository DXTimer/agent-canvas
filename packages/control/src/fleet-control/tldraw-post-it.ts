import type { CanvasDocumentMutation, CanvasObjectRecord } from "@agent-canvas/shared";

type UpdateObjectMutation = Extract<CanvasDocumentMutation, { type: "updateObject" }>;

export const POST_IT_WIDTH = 220;
export const POST_IT_HEIGHT = 184;
export const POST_IT_LABEL_PADDING = 16;
export const POST_IT_COLOR_STORAGE_KEY = "agent-canvas:last-post-it-color";

export const POST_IT_COLORS = [
  {
    value: "yellow",
    label: "Yellow",
    swatch: "#fed49a",
    darkSwatch: "#59451b",
    darkInk: "#fff4d6",
  },
  {
    value: "light-red",
    label: "Pink",
    swatch: "#f7a5a1",
    darkSwatch: "#5c2c2e",
    darkInk: "#ffe4e2",
  },
  {
    value: "light-blue",
    label: "Blue",
    swatch: "#9bc4fd",
    darkSwatch: "#243f66",
    darkInk: "#e4efff",
  },
  {
    value: "light-green",
    label: "Green",
    swatch: "#98d08a",
    darkSwatch: "#294f31",
    darkInk: "#e4f6e1",
  },
  {
    value: "light-violet",
    label: "Violet",
    swatch: "#dfb0f9",
    darkSwatch: "#51315f",
    darkInk: "#f5e5ff",
  },
  {
    value: "orange",
    label: "Orange",
    swatch: "#faa475",
    darkSwatch: "#633924",
    darkInk: "#ffe7d8",
  },
] as const;

export type TldrawPostItColor = (typeof POST_IT_COLORS)[number]["value"];

export function normalizeTldrawPostItColor(value: unknown): TldrawPostItColor {
  return POST_IT_COLORS.some((color) => color.value === value)
    ? (value as TldrawPostItColor)
    : "yellow";
}

export function tldrawPostItSwatch(value: unknown, mode: "light" | "dark" = "light") {
  const color = normalizeTldrawPostItColor(value);
  const paper = POST_IT_COLORS.find((item) => item.value === color) ?? POST_IT_COLORS[0];
  return mode === "dark" ? paper.darkSwatch : paper.swatch;
}

export function tldrawPostItInk(value: unknown, mode: "light" | "dark" = "light") {
  if (mode === "light") return "#22252a";
  const color = normalizeTldrawPostItColor(value);
  return (POST_IT_COLORS.find((item) => item.value === color) ?? POST_IT_COLORS[0]).darkInk;
}

export function tldrawPostItBorder(mode: "light" | "dark" = "light") {
  return mode === "dark" ? "rgba(255, 255, 255, .18)" : "rgba(54, 45, 30, .22)";
}

export function loadLastTldrawPostItColor(): TldrawPostItColor {
  try {
    return normalizeTldrawPostItColor(globalThis.localStorage?.getItem(POST_IT_COLOR_STORAGE_KEY));
  } catch {
    return "yellow";
  }
}

export function saveLastTldrawPostItColor(color: TldrawPostItColor) {
  try {
    globalThis.localStorage?.setItem(POST_IT_COLOR_STORAGE_KEY, color);
  } catch {
    // Storage can be unavailable in locked-down browser contexts; in-memory state still works.
  }
}

export function tldrawPostItScale(width: number | undefined) {
  return width && Number.isFinite(width) && width > 0 ? width / POST_IT_WIDTH : 1;
}

export function tldrawPostItFontSizeAdjustment(fontSizeAdjustment: unknown, growY: unknown) {
  const adjustment =
    typeof fontSizeAdjustment === "number" &&
    Number.isFinite(fontSizeAdjustment) &&
    fontSizeAdjustment > 0
      ? Math.min(1, fontSizeAdjustment)
      : 1;
  const overflow = typeof growY === "number" && Number.isFinite(growY) && growY > 0 ? growY : 0;
  if (overflow === 0) return adjustment;

  const availableTextHeight = POST_IT_HEIGHT - POST_IT_LABEL_PADDING * 2;
  return Math.max(
    0.1,
    adjustment * Math.sqrt(availableTextHeight / (availableTextHeight + overflow)),
  );
}

export function tldrawPostItText(title: string, description: string) {
  if (!description) return title;
  if (description === title || description.startsWith(`${title}\n`)) return description;
  return `${title}\n${description}`;
}

export function tldrawPostItObjectUpdate(
  object: Pick<CanvasObjectRecord, "id" | "content"> | undefined,
  localObjectId: string | undefined,
  text: string,
): UpdateObjectMutation | null {
  const objectId = object?.id ?? localObjectId;
  if (!objectId) return null;
  const title = text.split("\n")[0] || "Untitled note";
  return {
    type: "updateObject",
    id: objectId,
    patch: {
      title,
      content: {
        ...object?.content,
        type: "text",
        title,
        sub: text,
      },
    },
  };
}
