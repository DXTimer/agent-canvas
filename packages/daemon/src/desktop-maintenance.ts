import { existsSync } from "node:fs";
import { httpError } from "./http";

/** The desktop owns this private marker. No HTTP caller can enable or disable it. */
export function desktopMaintenanceActive(): boolean {
  const file = process.env.AGENT_CANVAS_DESKTOP_MAINTENANCE_FILE;
  return Boolean(file && existsSync(file));
}

export function assertDesktopWritable() {
  if (desktopMaintenanceActive())
    throw httpError(
      503,
      "Agent Canvas is installing an update. New local work is temporarily paused.",
    );
}
