import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";

let pool;
const scopeStorage = new AsyncLocalStorage();

export function withDatabaseScope(scope, operation) {
  return scopeStorage.run(scope, operation);
}

export function databaseScope() {
  return scopeStorage.getStore();
}

export function database() {
  const scope = databaseScope();
  const pool = rawDatabase();
  if (!scope) return pool;
  return {
    pool,
    scope,
    query: (...args) => transaction(pool, (client) => client.query(...args), scope),
  };
}

// Keep scoped writes on the connection that owns the worker's advisory lock.
export function scopedLockedConnection(client) {
  const scope = databaseScope();
  let tail = Promise.resolve();
  function runTransaction(operation) {
    const pending = tail.then(() => transaction(client, operation, scope));
    tail = pending.catch(() => {});
    return pending;
  }
  return {
    runTransaction,
    query: (...args) => runTransaction((connection) => connection.query(...args)),
  };
}

export function rawDatabase() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL || undefined,
      connectionTimeoutMillis: 5000,
      max: 16,
    });
    pool.on("error", reportIdleError);
  }
  return pool;
}

function reportIdleError() {
  console.error("PostgreSQL disconnected an idle connection");
}

export async function transaction(databaseOrClient, operation, scope = databaseOrClient.scope) {
  if (databaseOrClient.runTransaction) return databaseOrClient.runTransaction(operation);
  databaseOrClient = databaseOrClient.pool ?? databaseOrClient;
  const own = databaseOrClient instanceof pg.Pool;
  const client = own ? await databaseOrClient.connect() : databaseOrClient;
  let rollbackError;
  try {
    await client.query("BEGIN");
    if (scope) {
      await client.query("SELECT set_config('workbench.actor', $1, true), set_config('workbench.workspace', $2, true)",
        [scope.userId ?? "", scope.workspaceId ?? ""]);
    }
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((failure) => { rollbackError = failure; });
    throw error;
  } finally {
    if (own) client.release(rollbackError);
  }
}
