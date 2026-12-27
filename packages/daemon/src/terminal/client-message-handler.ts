import type { RawData } from "ws";
import type { LiveTerminalBackend } from "./backends";
import { isTerminalDeviceReport } from "./device-reports";
import { isRawTerminalInputSubmit } from "./input";

export type TerminalClientAction =
  | {
      type: "resize";
      cols: number;
      rows: number;
      outputGeometry?: true;
      visible?: boolean;
      focused?: boolean;
    }
  | { type: "ack"; units: number };

function webSocketDataToBuffer(data: RawData) {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function handleTerminalClientMessage({
  data,
  isBinary,
  liveTerminal,
}: {
  sessionId: string;
  data: RawData;
  isBinary: boolean;
  /** Absent once the PTY is gone; control frames are still parsed. */
  liveTerminal: LiveTerminalBackend | undefined;
}): TerminalClientAction | undefined {
  if (!isBinary) {
    const message = webSocketDataToBuffer(data).toString("utf8");
    try {
      const control = JSON.parse(message) as {
        type?: string;
        cols?: unknown;
        rows?: unknown;
        units?: unknown;
        outputGeometry?: unknown;
        visible?: unknown;
        focused?: unknown;
      };
      if (control.type === "ack") {
        // Flow control: the client reports how much output it has finished
        // parsing. The caller credits that client's send queue.
        const units = Number(control.units);
        if (Number.isFinite(units) && units >= 0) return { type: "ack", units };
        return;
      }
      if (control.type === "resize") {
        const cols = Number(control.cols);
        const rows = Number(control.rows);
        if (Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && rows >= 1) {
          // The caller applies the resize: the terminal is shared by every
          // connected client, so sizing is a policy decision across all of them.
          return {
            type: "resize",
            cols,
            rows,
            ...(control.outputGeometry === true ? { outputGeometry: true as const } : {}),
            ...(typeof control.visible === "boolean" ? { visible: control.visible } : {}),
            ...(typeof control.focused === "boolean" ? { focused: control.focused } : {}),
          };
        }
      }
    } catch {
      // Text frames are reserved for bridge control messages.
    }
    return;
  }

  const bytes = webSocketDataToBuffer(data);
  if (!liveTerminal) return;
  // A viewer answering a query the multiplexer already answered. Writing it
  // through would inject an ESC-prefixed sequence into whatever prompt is open.
  if (isTerminalDeviceReport(bytes)) return;
  liveTerminal.write(bytes);
}
