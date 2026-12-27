import { expect, test } from "bun:test";
import { renderPaneSnapshot } from "../../../../../daemon/src/terminal/rmux-control-helpers";
import { ghosttyTheme } from "./appearance";
import { GhosttyTerminalCore } from "./core";

test("replaying an rmux snapshot replaces Ghostty scrollback instead of duplicating it", async () => {
  const core = await GhosttyTerminalCore.create(40, 6, 8, 16, ghosttyTheme("dark"), () => {});
  const frame = renderPaneSnapshot(
    "screen-1\nscreen-2\nscreen-3\nscreen-4\nscreen-5\nscreen-6\n",
    "8:5",
    6,
    false,
    "│ 32-3 │ 🔨 moderation │\nhistory-2\nhistory-3\n",
  );
  try {
    for (let replay = 0; replay < 3; replay += 1) {
      core.write(frame);
      expect(core.scrollbarState()).toEqual({ total: 9, offset: 3, len: 6 });
      expect(core.snapshot().rowData.map((row) => row.text)).toEqual([
        "screen-1",
        "screen-2",
        "screen-3",
        "screen-4",
        "screen-5",
        "screen-6",
      ]);
      core.scroll(-999);
      expect(core.snapshot().rowData.map((row) => row.text)).toEqual([
        "│ 32-3 │ 🔨  moderation │",
        "history-2",
        "history-3",
        "screen-1",
        "screen-2",
        "screen-3",
      ]);
      // The next replay must also replace history while the viewer is scrolled up.
    }

    core.write(renderPaneSnapshot("fresh\n", "5:0", 6, false));
    expect(core.scrollbarState()).toEqual({ total: 6, offset: 0, len: 6 });
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual(["fresh", "", "", "", "", ""]);
  } finally {
    core.dispose();
  }
});
