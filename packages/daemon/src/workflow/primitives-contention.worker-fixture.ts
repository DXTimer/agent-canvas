import { openDaemonConnection } from "../db/busy-timeout";

declare const self: Worker;
self.onmessage = (
  event: MessageEvent<{
    path: string;
    signal: SharedArrayBuffer;
    holdMs: number;
    disableSchedule?: boolean;
  }>,
) => {
  const db = openDaemonConnection(event.data.path);
  const signal = new Int32Array(event.data.signal);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (event.data.disableSchedule)
      db.prepare("UPDATE workflow_primitive_schedules SET enabled=0").run();
    self.postMessage("held");
    Atomics.wait(signal, 0, 0, event.data.holdMs);
    db.exec("COMMIT");
    Atomics.store(signal, 1, 1);
    self.postMessage("released");
  } finally {
    db.close();
  }
};
