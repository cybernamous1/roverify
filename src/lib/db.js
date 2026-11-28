import { UserError } from "./util.js";

// Safe message for users; raw D1 text stays in `detail` for logs.
export class DbError extends UserError {
  constructor(detail) {
    super("The database is having trouble right now. Please try again shortly.");
    this.name = "DbError";
    this.detail = detail;
    this.unique = /UNIQUE constraint/i.test(detail); // a UNIQUE rule rejected the write
  }
}
async function run(fn) {
  try { return await fn(); } catch (error) { throw new DbError(String(error?.message ?? error)); }
}
export const first = (db, sql, ...params) => run(() => db.prepare(sql).bind(...params).first());
export const all = (db, sql, ...params) => run(async () => (await db.prepare(sql).bind(...params).all()).results || []);
export const exec = (db, sql, ...params) => run(() => db.prepare(sql).bind(...params).run());
export const batch = (db, statements) => run(() => db.batch(statements)); // one round trip, atomic
