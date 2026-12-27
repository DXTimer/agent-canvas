import type { FileImportQueueStorage, PersistedFileImportJob } from "./types";

const JOB_STORE = "jobs";
const PAYLOAD_STORE = "payloads";

export function createIndexedDbFileImportStorage(
  databaseName = "agent-canvas-file-imports",
): FileImportQueueStorage {
  let databasePromise: Promise<IDBDatabase> | undefined;

  const database = () => {
    if (typeof indexedDB === "undefined") {
      throw new Error("Persistent file imports require IndexedDB.");
    }
    databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(databaseName, 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(JOB_STORE)) {
          db.createObjectStore(JOB_STORE, { keyPath: "localId" });
        }
        if (!db.objectStoreNames.contains(PAYLOAD_STORE)) {
          db.createObjectStore(PAYLOAD_STORE);
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error ?? new Error("Could not open import storage."));
      open.onblocked = () => reject(new Error("File import storage upgrade is blocked."));
    });
    return databasePromise;
  };

  const transact = async <T>(
    storeName: string,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await database();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const result = operation(transaction.objectStore(storeName));
      let value!: T;
      result.onsuccess = () => {
        value = result.result;
      };
      result.onerror = () => reject(result.error ?? new Error("File import storage failed."));
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("File import storage transaction aborted."));
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("File import storage transaction failed."));
    });
  };

  return {
    listJobs: () =>
      transact<PersistedFileImportJob[]>(JOB_STORE, "readonly", (store) => store.getAll()),
    listPayloadIds: async () =>
      (await transact<IDBValidKey[]>(PAYLOAD_STORE, "readonly", (store) => store.getAllKeys())).map(
        String,
      ),
    putJob: async (job) => {
      await transact<IDBValidKey>(JOB_STORE, "readwrite", (store) =>
        store.put(structuredClone(job)),
      );
    },
    deleteJob: async (localId) => {
      await transact<undefined>(JOB_STORE, "readwrite", (store) => store.delete(localId));
    },
    putPayload: async (payloadId, payload) => {
      await transact<IDBValidKey>(PAYLOAD_STORE, "readwrite", (store) =>
        store.put(payload, payloadId),
      );
    },
    getPayload: (payloadId) =>
      transact<Blob | undefined>(PAYLOAD_STORE, "readonly", (store) => store.get(payloadId)),
    deletePayload: async (payloadId) => {
      await transact<undefined>(PAYLOAD_STORE, "readwrite", (store) => store.delete(payloadId));
    },
  };
}

export class MemoryFileImportStorage implements FileImportQueueStorage {
  readonly jobs = new Map<string, PersistedFileImportJob>();
  readonly payloads = new Map<string, Blob>();

  async listJobs() {
    return [...this.jobs.values()].map((job) => structuredClone(job));
  }

  async listPayloadIds() {
    return [...this.payloads.keys()];
  }

  async putJob(job: PersistedFileImportJob) {
    this.jobs.set(job.localId, structuredClone(job));
  }

  async deleteJob(localId: string) {
    this.jobs.delete(localId);
  }

  async putPayload(payloadId: string, payload: Blob) {
    this.payloads.set(payloadId, payload);
  }

  async getPayload(payloadId: string) {
    return this.payloads.get(payloadId);
  }

  async deletePayload(payloadId: string) {
    this.payloads.delete(payloadId);
  }
}
