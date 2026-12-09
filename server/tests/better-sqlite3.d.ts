declare module 'better-sqlite3' {
  interface Statement {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number };
  }
  class Database {
    constructor(filename: string);
    prepare(sql: string): Statement;
    exec(sql: string): this;
    close(): void;
  }
  export default Database;
}
