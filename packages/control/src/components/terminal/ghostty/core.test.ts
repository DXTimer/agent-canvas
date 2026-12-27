import { expect, test } from "bun:test";
import { GhosttyTerminalCore } from "./core";
import { ghosttyTheme } from "./appearance";
import { contrastRatio, readableForeground } from "./contrast";
import { loadGhosttyRuntime } from "./runtime";

test("Ghostty mouse reports follow fractional rendered cell dimensions", async () => {
  const width = 7.826171875;
  const height = 17.6;
  const core = await GhosttyTerminalCore.create(
    120,
    50,
    width,
    height,
    ghosttyTheme("dark"),
    () => {},
  );
  try {
    core.write("\x1b[?1000h\x1b[?1006h");
    const input = {
      action: "press" as const,
      button: 1,
      mods: 0,
      x: 0,
      y: 0,
      screenWidth: 1000,
      screenHeight: 900,
      cellWidth: width,
      cellHeight: height,
      paddingLeft: 4,
      paddingRight: 4,
      paddingTop: 4,
      paddingBottom: 4,
      anyButtonPressed: true,
    };
    for (const cellWidth of [7.2, width]) {
      for (const column of [0, 5, 40, 80]) {
        for (const row of [0, 14, 30]) {
          expect(
            core.encodeMouse({
              ...input,
              cellWidth,
              x: 4 + (column + 0.5) * cellWidth,
              y: 4 + (row + 0.5) * height,
            }),
          ).toBe(`\x1b[<0;${column + 1};${row + 1}M`);
        }
      }
    }
    core.write("\x1b[?1016h");
    expect(core.encodeMouse({ ...input, x: 321.75, y: 189.25 })).toBe("\x1b[<0;318;185M");
    expect(
      core.encodeMouse({ ...input, paddingLeft: 4.25, paddingTop: 4.75, x: 322.1, y: 190.9 }),
    ).toBe("\x1b[<0;318;186M");
  } finally {
    core.dispose();
  }
});

test("snapshot views refresh after another terminal grows shared WASM memory", async () => {
  const core = await GhosttyTerminalCore.create(40, 8, 8, 16, ghosttyTheme("dark"), () => {});
  try {
    core.write("BEFORE");
    core.snapshot();
    const runtime = await loadGhosttyRuntime();
    const previous = runtime.currentMemoryView();
    runtime.memory.grow(1);
    core.write("\r\x1b[32mAFTER e\u0301日\x1b[0m");
    const cells = core.snapshot().rowData[0]!.cells;
    expect(runtime.currentMemoryView().buffer).not.toBe(previous.buffer);
    expect(cells[6]!.text).toBe("e\u0301");
    expect(cells[7]!.text).toBe("日");
    expect(cells[8]!.wide).toBe(2);
    expect(cells[9]!.foreground).toEqual(ghosttyTheme("dark").foreground);
  } finally {
    core.dispose();
  }
});

test("contrast cache distinguishes RGB pairs and changed minimum ratios", () => {
  const foreground = { r: 0, g: 0, b: 0 };
  const background = { r: 0, g: 0, b: 1 };
  const normal = readableForeground(foreground, background, 4.5);
  const stronger = readableForeground(foreground, background, 7);
  expect(contrastRatio(stronger, background)).toBeGreaterThanOrEqual(7);
  expect(stronger).not.toEqual(normal);
  expect(readableForeground(foreground, background, 4.5)).toEqual(normal);
  const light = { r: 255, g: 255, b: 255 };
  expect(readableForeground(foreground, light, 4.5)).toEqual(foreground);
  expect(readableForeground(light, foreground, 4.5)).toEqual(light);
});

// These tests instantiate the vendored WASM engine, not a terminal double.
test("Ghostty reads cell styles, graphemes and selection together without leaking adjacent cell state", async () => {
  const theme = { ...ghosttyTheme("dark"), minimumContrastRatio: 1 };
  const core = await GhosttyTerminalCore.create(40, 8, 8, 16, theme, () => {});
  try {
    core.write("\x1b[1;3;4;38;2;210;100;50mA\x1b[0me\u0301日Z");
    core.setSelection({ x: 1, y: 0 }, { x: 3, y: 0 });
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]).toMatchObject({
      text: "A",
      bold: true,
      italic: true,
      underline: true,
      selected: false,
      foreground: { r: 210, g: 100, b: 50 },
    });
    expect(cells[1]).toMatchObject({
      text: "e\u0301",
      bold: false,
      italic: false,
      underline: false,
      selected: true,
      foreground: theme.foreground,
    });
    expect(cells[2]).toMatchObject({ text: "日", selected: true });
    expect(cells[3]).toMatchObject({ text: "", wide: 2, selected: true });
    expect(cells[4]).toMatchObject({ text: "Z", selected: false });
    core.clearSelection();
    expect(core.snapshot().rowData[0]!.cells.every((cell) => !cell.selected)).toBe(true);
  } finally {
    core.dispose();
  }
});

test("Ghostty batched colors preserve default, explicit and inverse adjacent cells", async () => {
  const theme = { ...ghosttyTheme("dark"), minimumContrastRatio: 1 };
  const foreground = { r: 210, g: 100, b: 50 };
  const background = { r: 12, g: 34, b: 56 };
  const core = await GhosttyTerminalCore.create(40, 8, 8, 16, theme, () => {});
  try {
    core.write(
      "\x1b[38;2;210;100;50;48;2;12;34;56mA\x1b[0mB" +
        "\x1b[48;2;12;34;56mC\x1b[0;38;2;210;100;50mD\x1b[0mE" +
        "\x1b[7mF\x1b[0mG",
    );
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]).toMatchObject({ text: "A", foreground, background });
    expect(cells[1]).toMatchObject({
      text: "B",
      foreground: theme.foreground,
      background: theme.background,
    });
    expect(cells[2]).toMatchObject({ text: "C", foreground: theme.foreground, background });
    expect(cells[3]).toMatchObject({ text: "D", foreground, background: theme.background });
    expect(cells[4]).toMatchObject({
      text: "E",
      foreground: theme.foreground,
      background: theme.background,
    });
    expect(cells[5]).toMatchObject({
      text: "F",
      foreground: theme.background,
      background: theme.foreground,
    });
    expect(cells[6]).toMatchObject({
      text: "G",
      foreground: theme.foreground,
      background: theme.background,
    });
    core.setTheme({ ...ghosttyTheme("light"), minimumContrastRatio: 1 });
    const light = core.snapshot().rowData[0]!.cells;
    expect(light[0]).toMatchObject({ foreground, background });
    expect(light[1]).toMatchObject({
      foreground: ghosttyTheme("light").foreground,
      background: ghosttyTheme("light").background,
    });
    expect(light[2]).toMatchObject({ foreground: ghosttyTheme("light").foreground, background });
  } finally {
    core.dispose();
  }
});

test("Ghostty tracks synchronized output across split control sequences and resets", async () => {
  const core = await GhosttyTerminalCore.create(80, 24, 8, 16, ghosttyTheme("dark"), () => {});
  try {
    expect(core.isSynchronizedOutput()).toBe(false);
    core.write("\x1b[?202");
    expect(core.isSynchronizedOutput()).toBe(false);
    core.write("6h\x1b[HPartial frame");
    expect(core.isSynchronizedOutput()).toBe(true);
    core.write("\x1b[?2026l");
    expect(core.isSynchronizedOutput()).toBe(false);
    core.write("\x1b[?2026h");
    core.resetAndWrite("Restored snapshot");
    expect(core.isSynchronizedOutput()).toBe(false);
    core.write("\x1b[?2026h");
    core.resize(100, 30, 8, 16);
    expect(core.isSynchronizedOutput()).toBe(false);
  } finally {
    core.dispose();
  }
});

test("Ghostty keeps Claude's dark question readable without lightening its logo", async () => {
  const core = await GhosttyTerminalCore.create(80, 24, 8, 16, ghosttyTheme("dark"), () => {});
  try {
    core.write("\x1b[38;5;16mQuestion\x1b[0m\x1b[48;5;16mLogo\x1b[0m");
    const cells = core.snapshot().rowData[0]!.cells;
    expect(contrastRatio(cells[0]!.foreground, cells[0]!.background)).toBeGreaterThanOrEqual(4.5);
    expect(cells[8]!.background).toEqual({ r: 0, g: 0, b: 0 });
    core.setTheme(ghosttyTheme("light"));
    const light = core.snapshot().rowData[0]!.cells[0]!;
    expect(light.foreground).toEqual({ r: 0, g: 0, b: 0 });
    expect(light.background).toEqual({ r: 252, g: 252, b: 252 });
    expect(contrastRatio(light.foreground, light.background)).toBeGreaterThanOrEqual(4.5);
  } finally {
    core.dispose();
  }
});

test("Ghostty preserves block artwork colors across background, inverse, dim and theme changes", async () => {
  const core = await GhosttyTerminalCore.create(80, 24, 8, 16, ghosttyTheme("dark"), () => {});
  try {
    core.write("\x1b[38;2;40;20;10m█\x1b[48;2;0;0;0m▛\x1b[7m▝\x1b[27;2m▐\x1b[0m");
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]!.foreground).toEqual({ r: 40, g: 20, b: 10 });
    expect(cells[1]!.foreground).toEqual(cells[0]!.foreground);
    expect(cells[2]).toMatchObject({
      foreground: { r: 0, g: 0, b: 0 },
      background: { r: 40, g: 20, b: 10 },
    });
    expect(cells[3]!.foreground).toEqual({ r: 24, g: 12, b: 6 });
    core.setTheme(ghosttyTheme("light"));
    expect(core.snapshot().rowData[0]!.cells[0]!.foreground).toEqual(cells[0]!.foreground);
  } finally {
    core.dispose();
  }
});

test("Ghostty preserves its native indexed palette and OSC overrides across theme changes", async () => {
  const theme = { ...ghosttyTheme("dark"), minimumContrastRatio: 1 };
  const core = await GhosttyTerminalCore.create(80, 24, 8, 16, theme, () => {});
  try {
    core.write("\x1b[38;5;105mX\x1b[0m");
    expect(core.snapshot().rowData[0]!.cells[0]!.foreground).toEqual({ r: 135, g: 135, b: 255 });
    core.write("\x1b]4;105;rgb:ff/00/00\x07");
    core.setTheme({ ...ghosttyTheme("light"), minimumContrastRatio: 1 });
    expect(core.snapshot().rowData[0]!.cells[0]!.foreground).toEqual({ r: 255, g: 0, b: 0 });
  } finally {
    core.dispose();
  }
});

test("Ghostty parses split UTF-8, answers device reports, and brackets multiline paste after rmux snapshots", async () => {
  const replies: string[] = [];
  const core = await GhosttyTerminalCore.create(80, 24, 8, 16, ghosttyTheme("dark"), (text) =>
    replies.push(text),
  );
  try {
    const bytes = new TextEncoder().encode("café 日本語");
    for (const byte of bytes) core.write(new Uint8Array([byte]));
    expect(
      core
        .snapshot()
        .rowData[0]!.cells.map((cell) => cell.text)
        .join(""),
    ).toBe("café 日本語");
    core.write("\x1b[5n");
    expect(replies).toEqual(["\x1b[0n"]);
    expect(core.encodePaste("one\ntwo")).toBe("\x1b[200~one\rtwo\x1b[201~");
    core.write("\x1b[?2004h");
    expect(core.encodePaste("one")).toBe("\x1b[200~one\x1b[201~");
    expect(core.encodePaste("one\ntwo")).toBe("\x1b[200~one\rtwo\x1b[201~");
  } finally {
    core.dispose();
  }
});
