import { createHttpFileImportClient, type HttpFileImportClientOptions } from "./client";
import { FileImportQueue, type FileImportQueueOptions } from "./queue";
import { createIndexedDbFileImportStorage } from "./storage";

export type BrowserFileImportQueueOptions = HttpFileImportClientOptions &
  Omit<FileImportQueueOptions, "client" | "storage"> & {
    databaseName?: string;
  };

export function createBrowserFileImportQueue(options: BrowserFileImportQueueOptions = {}) {
  const { basePath, actorId, fetch, databaseName, ...queueOptions } = options;
  return new FileImportQueue({
    ...queueOptions,
    client: createHttpFileImportClient({ basePath, actorId, fetch }),
    storage: createIndexedDbFileImportStorage(databaseName),
  });
}
