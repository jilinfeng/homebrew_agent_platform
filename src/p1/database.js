import pg from "pg";

let pool;

export function database() {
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

export async function transaction(databaseOrClient, operation) {
  const own = databaseOrClient instanceof pg.Pool;
  const client = own ? await databaseOrClient.connect() : databaseOrClient;
  let rollbackError;
  try {
    await client.query("BEGIN");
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
