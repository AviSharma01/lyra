// Node's built-in SQLite, used only by tests to run the real SQL (the app has no @types/node).
declare module "node:sqlite" {
  type SqlValue = null | number | bigint | string | Uint8Array;

  interface StatementSync {
    all(...params: SqlValue[]): Record<string, SqlValue>[];
    get(...params: SqlValue[]): Record<string, SqlValue> | undefined;
    run(...params: SqlValue[]): unknown;
  }

  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
  }
}
