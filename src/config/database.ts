import { Pool } from 'pg';
import dotenv from 'dotenv';
import { errorFingerprint, logger, safeErrorCode } from '../shared/observability/logger';

dotenv.config();

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const connectionOptions = {
  connectionString: process.env.DATABASE_URL,
  max: readPositiveIntEnv('PG_POOL_MAX', 10),
  connectionTimeoutMillis: readPositiveIntEnv('PG_CONNECTION_TIMEOUT_MS', 5_000),
  idleTimeoutMillis: readPositiveIntEnv('PG_IDLE_TIMEOUT_MS', 30_000),
  maxLifetimeSeconds: readPositiveIntEnv('PG_MAX_LIFETIME_SECONDS', 300),
  statement_timeout: readPositiveIntEnv('PG_STATEMENT_TIMEOUT_MS', 20_000),
  query_timeout: readPositiveIntEnv('PG_QUERY_TIMEOUT_MS', 25_000),
  lock_timeout: readPositiveIntEnv('PG_LOCK_TIMEOUT_MS', 5_000),
  idle_in_transaction_session_timeout: readPositiveIntEnv('PG_IDLE_TX_TIMEOUT_MS', 15_000),
};
const pool = new Pool(connectionOptions);

// The periodic security check must not queue behind business transactions.
// A failed check still suspends access and requires full reconciliation.
// At most one extra connection, acquired lazily, never shared with writes.
export const realtimeGuardPool = new Pool({
  ...connectionOptions,
  max: 1,
  allowExitOnIdle: true,
  application_name: 'cerp-realtime-guard',
});
realtimeGuardPool.on('error', (err) => {
  logger.error('realtime_guard_pool_error', {
    failure_code: safeErrorCode(err),
    error_fingerprint: errorFingerprint(err),
  });
});

pool.on('connect', (client) => {
  // Pool errors cover idle clients. A checked-out client must also keep an
  // error listener while a transaction or recurring task owns it. Query
  // rejections still propagate to their existing rollback/release handlers.
  client.on('error', (err) => {
    logger.error('database_client_error', {
      failure_code: safeErrorCode(err),
      error_fingerprint: errorFingerprint(err),
    });
  });
  logger.info('database_connection_opened');
});

pool.on('error', (err) => {
  logger.error('database_pool_error', {
    failure_code: safeErrorCode(err),
    error_fingerprint: errorFingerprint(err),
    pool_total: pool.totalCount,
    pool_idle: pool.idleCount,
    pool_waiting: pool.waitingCount,
  });
});

export default pool;
