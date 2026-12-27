import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Only dev.mjs uses this entry point. If the launcher is killed before it can
// forward a signal, its IPC channel closes and its children must not become
// orphaned listeners. The installed Host and standalone daemon are unaffected.
if (!process.connected) throw new Error("Development entry requires its launcher IPC channel.");
process.on("disconnect", () => process.exit(0));
process.channel?.unref();

const [, , entry, ...args] = process.argv;
if (!entry) throw new Error("Missing development entry point.");
const filename = resolve(entry);
process.argv = [process.argv[0], filename, ...args];
await import(pathToFileURL(filename).href);
