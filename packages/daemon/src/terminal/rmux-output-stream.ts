import { createConnection, type Socket } from "node:net";
import { join } from "node:path";

// rmux 0.9's detached wire v5 uses length-prefixed bincode (fixed-width LE).
// Control-mode %output omits sequence numbers, so it cannot be reconciled with
// a snapshot. Keep this small, version-checked binding at the adapter boundary.
// DTOs: rmux-proto/{request,response}/pane.rs; envelope.rs; frame_kind.rs.
const WIRE_VERSION = 5;
const MAX_FRAME = 8 * 1024 * 1024;

export class RmuxOutputStream {
  private readonly socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private pending?: { resolve: (data: Buffer) => void; reject: (error: Error) => void };
  private failure?: Error;
  private readonly ready: Promise<void>;
  private subscription = 0;
  private draining?: Promise<number>;
  private drainRequested = false;

  constructor(
    socketName: string,
    sessionName: string,
    env: NodeJS.ProcessEnv,
    oldest: boolean,
    private readonly onOutput: (bytes: Buffer, sequence: number) => void,
  ) {
    const root = env.RMUX_TMPDIR || env.TMUX_TMPDIR || "/tmp";
    this.socket = createConnection(join(root, `rmux-${process.getuid!()}`, socketName));
    this.socket.on("data", (bytes) =>
      this.receive(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)),
    );
    this.socket.on("error", (error) => this.fail(error));
    this.socket.on("close", () => this.fail(new Error("rmux output connection closed")));
    this.socket.setTimeout(5_000, () => this.fail(new Error("rmux output request timed out")));
    const name = Buffer.from(sessionName);
    this.ready = this.request(
      Buffer.concat([u32(95), u64(name.length), name, u32(0), u32(0), u32(oldest ? 1 : 0)]),
    ).then((response) => {
      const reader = new Reader(response);
      reader.expectKind(81);
      this.subscription = reader.u64();
    });
    // The owner observes failures through drain(), including spawn failures.
    void this.ready.catch(() => {});
  }

  drain(): Promise<number> {
    // A notification can arrive after rmux answered the current request but
    // before that response reaches us. Remember it instead of losing the
    // wakeup and leaving fresh output behind the 100ms recovery poll.
    this.drainRequested = true;
    return (this.draining ??= this.readAvailable().finally(() => {
      this.draining = undefined;
    }));
  }

  async boundary() {
    // A coalesced poll may already have been answered before the caller began
    // its capture. Follow it with a fresh request so the watermark cannot lag
    // the transcript revision sampled by that caller.
    await this.drain();
    return this.drain();
  }

  close() {
    this.fail(new Error("rmux output stream disposed"));
  }

  private async readAvailable() {
    await this.ready;
    for (;;) {
      this.drainRequested = false;
      const response = await this.request(
        Buffer.concat([u32(97), u64(this.subscription), Buffer.from([0])]),
      );
      const reader = new Reader(response);
      reader.expectKind(83); // A lag response (84) is an explicit stream failure.
      reader.u64(); // subscription id
      const nextSequence = reader.u64();
      reader.u64(); // missed events
      const count = reader.u64();
      for (let index = 0; index < count; index++) {
        const sequence = reader.u64();
        this.onOutput(reader.bytes(), sequence);
      }
      const more = reader.bool();
      if (!more && !this.drainRequested) return nextSequence;
    }
  }

  private request(payload: Buffer): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error("Overlapping rmux output request"));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.socket.setTimeout(5_000);
      this.socket.write(
        Buffer.concat([Buffer.from([0x52, WIRE_VERSION]), u32(payload.length), payload]),
      );
    });
  }

  private receive(bytes: Buffer) {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    if (this.buffer.length < 6) return;
    if (this.buffer[0] !== 0x52 || this.buffer[1] !== WIRE_VERSION) {
      this.fail(new Error("Unsupported rmux output protocol; rmux wire v5 is required"));
      return;
    }
    const length = this.buffer.readUInt32LE(2);
    if (!length || length > MAX_FRAME) {
      this.fail(new Error("Invalid rmux output frame length"));
      return;
    }
    if (this.buffer.length < 6 + length) return;
    const payload = this.buffer.subarray(6, 6 + length);
    this.buffer = this.buffer.subarray(6 + length);
    const pending = this.pending;
    this.pending = undefined;
    this.socket.setTimeout(0);
    if (!pending || this.buffer.length) {
      this.fail(new Error("Unexpected rmux output response"));
      pending?.reject(this.failure!);
      return;
    }
    pending.resolve(payload);
  }

  private fail(error: Error) {
    this.failure ??= error;
    this.pending?.reject(this.failure);
    this.pending = undefined;
    this.socket.destroy();
  }
}

function u32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function u64(value: number) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}

  expectKind(expected: number) {
    const kind = this.data.readUInt32LE(this.offset);
    this.offset += 4;
    if (kind !== expected) throw new Error(`rmux output response ${kind}; expected ${expected}`);
  }

  u64() {
    const value = Number(this.data.readBigUInt64LE(this.offset));
    this.offset += 8;
    if (!Number.isSafeInteger(value)) throw new Error("Invalid rmux output counter");
    return value;
  }

  bytes() {
    const length = this.u64();
    if (length > this.data.length - this.offset) throw new Error("Truncated rmux output bytes");
    const bytes = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }

  bool() {
    if (this.offset >= this.data.length) throw new Error("Truncated rmux output flag");
    return this.data[this.offset++] !== 0;
  }
}
