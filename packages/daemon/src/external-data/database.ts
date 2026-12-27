export type ExternalDataStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type ExternalDataDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): ExternalDataStatement;
};
