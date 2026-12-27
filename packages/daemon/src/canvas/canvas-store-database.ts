type CanvasStoreStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type CanvasStoreDatabase = {
  prepare(sql: string): CanvasStoreStatement;
};
