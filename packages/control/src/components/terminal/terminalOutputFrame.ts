/** Binary envelopes are negotiated with outputGeometry in the resize message. */
export function decodeTerminalOutputFrame(bytes: ArrayBuffer) {
  const frame = JSON.parse(new TextDecoder().decode(bytes)) as {
    type?: unknown;
    cols?: unknown;
    rows?: unknown;
    data?: unknown;
  };
  if (
    frame.type !== "output" ||
    typeof frame.cols !== "number" ||
    !Number.isInteger(frame.cols) ||
    frame.cols < 2 ||
    typeof frame.rows !== "number" ||
    !Number.isInteger(frame.rows) ||
    frame.rows < 1 ||
    typeof frame.data !== "string"
  )
    throw new Error("Invalid terminal output frame");
  return { cols: frame.cols, rows: frame.rows, data: frame.data };
}
