// SQLite replacement for dynamo.ts. Every exported function keeps the
// signature and result shape of its DynamoDB counterpart so the handlers in
// lambdas/ run unchanged. WebSocket connections are in-process (connections.ts).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'fs';
import { join } from 'path';
import type { ShotRawRecord, CityEntry, LibraryEntryRecord } from './types.js';

export {
  putConnection,
  deleteConnection,
  getAllConnections,
  updateConnectionTtl,
  putConnectionWithDevice,
  getConnectionsByDeviceId,
  getConnection,
} from './connections.js';

const DATA_DIR = process.env.DATA_DIR || './data';

/** TTL for raw events: 180 days */
const RAW_TTL_DAYS = parseInt(process.env.RAW_TTL_DAYS || '180', 10);

/** TTL for idempotency keys: 1 hour */
const IDEMPOTENCY_TTL_SECONDS = 3600;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shots_raw (
  pk TEXT NOT NULL, sk TEXT NOT NULL,
  city TEXT, country_code TEXT, lat REAL, lon REAL, profile TEXT,
  software_name TEXT, software_version TEXT, machine_model TEXT,
  ts INTEGER NOT NULL, event_id TEXT NOT NULL, ttl INTEGER NOT NULL,
  PRIMARY KEY (pk, sk)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS shots_raw_ts ON shots_raw (ts);

CREATE TABLE IF NOT EXISTS shots_agg (
  pk TEXT NOT NULL, sk TEXT NOT NULL,
  count INTEGER NOT NULL, last_ts INTEGER NOT NULL,
  city TEXT, country_code TEXT, profile TEXT,
  PRIMARY KEY (pk, sk)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cities (
  city_lower TEXT NOT NULL, country_code TEXT NOT NULL,
  city TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, population INTEGER,
  PRIMARY KEY (city_lower, country_code)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS idempotency (
  idempotency_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, ttl INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rate_limit (
  pk TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL, ttl INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS library (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL, type TEXT NOT NULL, tags TEXT NOT NULL,
  appVersion TEXT NOT NULL, data TEXT NOT NULL, dataHash TEXT NOT NULL, deviceId TEXT NOT NULL,
  downloads INTEGER NOT NULL DEFAULT 0, flagCount INTEGER NOT NULL DEFAULT 0,
  hasThumbnailFull INTEGER NOT NULL, hasThumbnailCompact INTEGER NOT NULL,
  createdAt TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS library_type ON library (type, createdAt);
CREATE INDEX IF NOT EXISTS library_device ON library (deviceId, createdAt);
CREATE INDEX IF NOT EXISTS library_hash ON library (dataHash);

CREATE TABLE IF NOT EXISTS library_deletions (
  sk TEXT PRIMARY KEY, entryId TEXT NOT NULL, deletedAt TEXT NOT NULL, ttl INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS device_state (
  device_id TEXT PRIMARY KEY, isAwake INTEGER NOT NULL, last_updated TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS fcm_tokens (
  device_id TEXT NOT NULL, fcm_token TEXT NOT NULL, platform TEXT NOT NULL,
  last_updated TEXT NOT NULL, ttl INTEGER NOT NULL,
  PRIMARY KEY (device_id, fcm_token)
) WITHOUT ROWID;
`;

let database: DatabaseSync | null = null;

export function db(): DatabaseSync {
  if (!database) {
    mkdirSync(DATA_DIR, { recursive: true });
    database = new DatabaseSync(join(DATA_DIR, 'decenza.db'));
    database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    database.exec(SCHEMA);
  }
  return database;
}

export function closeDb(): void {
  database?.close();
  database = null;
}

/** DynamoDB expired items lazily via TTL; this does the same on a timer. */
export function sweepExpired(): void {
  const now = Math.floor(Date.now() / 1000);
  for (const table of ['shots_raw', 'idempotency', 'rate_limit', 'library_deletions', 'fcm_tokens']) {
    db().prepare(`DELETE FROM ${table} WHERE ttl < ?`).run(now);
  }
}

function transaction<T>(fn: () => T): T {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

// ============ Raw Shots ============

export async function putRawShot(record: Omit<ShotRawRecord, 'ttl'>): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + (RAW_TTL_DAYS * 24 * 60 * 60);
  db().prepare(`INSERT OR REPLACE INTO shots_raw
    (pk, sk, city, country_code, lat, lon, profile, software_name, software_version, machine_model, ts, event_id, ttl)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    record.pk, record.sk, record.city, record.country_code, record.lat, record.lon, record.profile,
    record.software_name, record.software_version, record.machine_model, record.ts, record.event_id, ttl);
}

export async function getRecentShots(limit: number = 20): Promise<ShotRawRecord[]> {
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  return db().prepare(`SELECT * FROM shots_raw WHERE pk IN (?, ?) ORDER BY pk DESC, sk DESC LIMIT ?`)
    .all(`DAY#${today}`, `DAY#${yesterday}`, limit) as unknown as ShotRawRecord[];
}

export async function getShotsByDay(day: string): Promise<ShotRawRecord[]> {
  return db().prepare(`SELECT * FROM shots_raw WHERE pk = ? ORDER BY sk DESC`)
    .all(`DAY#${day}`) as unknown as ShotRawRecord[];
}

/** Shots since `sinceMs`, newest first; replaces exportShots' per-day queries. */
export function getShotsSince(sinceMs: number, limit: number): ShotRawRecord[] {
  return db().prepare(`SELECT * FROM shots_raw WHERE ts >= ? ORDER BY ts DESC LIMIT ?`)
    .all(sinceMs, limit) as unknown as ShotRawRecord[];
}

// ============ Aggregates ============

export async function incrementAggregate(
  city: string,
  countryCode: string,
  profile: string,
  ts: number
): Promise<void> {
  const day = new Date(ts).toISOString().split('T')[0];
  const upsert = db().prepare(`INSERT INTO shots_agg (pk, sk, count, last_ts, city, country_code, profile)
    VALUES (?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT (pk, sk) DO UPDATE SET count = count + 1, last_ts = excluded.last_ts,
      city = COALESCE(excluded.city, city), country_code = COALESCE(excluded.country_code, country_code),
      profile = COALESCE(excluded.profile, profile)`);
  transaction(() => {
    upsert.run(`CITY#${city}#CC#${countryCode}`, `DAY#${day}#PROFILE#${profile}`, ts, null, null, null);
    upsert.run(`DAY#${day}`, 'TOTAL', ts, null, null, null);
    upsert.run(`DAY#${day}`, `CITY#${city}#CC#${countryCode}`, ts, city, countryCode, null);
    upsert.run(`DAY#${day}`, `PROFILE#${profile}`, ts, null, null, profile);
  });
}

export async function getDailyTotal(day: string): Promise<number> {
  const row = db().prepare(`SELECT count FROM shots_agg WHERE pk = ? AND sk = 'TOTAL'`).get(`DAY#${day}`) as
    { count: number } | undefined;
  return row?.count || 0;
}

export async function getTopCitiesForDay(day: string, limit: number = 5): Promise<Array<{ city: string; count: number }>> {
  return db().prepare(`SELECT city, count FROM shots_agg
    WHERE pk = ? AND sk LIKE 'CITY#%' AND city IS NOT NULL ORDER BY count DESC LIMIT ?`)
    .all(`DAY#${day}`, limit) as Array<{ city: string; count: number }>;
}

export async function getTopProfilesForDay(day: string, limit: number = 5): Promise<Array<{ profile: string; count: number }>> {
  return db().prepare(`SELECT profile, count FROM shots_agg
    WHERE pk = ? AND sk LIKE 'PROFILE#%' AND profile IS NOT NULL ORDER BY count DESC LIMIT ?`)
    .all(`DAY#${day}`, limit) as Array<{ profile: string; count: number }>;
}

// ============ Cities Lookup ============

function toCity(row: Record<string, unknown> | undefined): CityEntry | null {
  if (!row) return null;
  return {
    city: row.city as string,
    country_code: row.country_code as string,
    lat: row.lat as number,
    lon: row.lon as number,
    ...(row.population != null ? { population: row.population as number } : {}),
  };
}

export async function lookupCity(city: string, countryCode?: string): Promise<CityEntry | null> {
  const normalizedCity = city.toLowerCase().trim();

  // Try with country code first
  if (countryCode) {
    const exact = toCity(db().prepare(`SELECT * FROM cities WHERE city_lower = ? AND country_code = ?`)
      .get(normalizedCity, countryCode.toUpperCase()) as Record<string, unknown> | undefined);
    if (exact) return exact;
  }

  // Fall back to query without country code (return first match)
  return toCity(db().prepare(`SELECT * FROM cities WHERE city_lower = ? ORDER BY country_code LIMIT 1`)
    .get(normalizedCity) as Record<string, unknown> | undefined);
}

export function putCity(city: CityEntry): void {
  db().prepare(`INSERT OR REPLACE INTO cities (city_lower, country_code, city, lat, lon, population)
    VALUES (?, ?, ?, ?, ?, ?)`).run(city.city.toLowerCase(), city.country_code, city.city, city.lat, city.lon,
    city.population ?? null);
}

export function countCities(): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM cities`).get() as { n: number }).n;
}

// ============ Idempotency ============

export async function checkIdempotencyKey(key: string): Promise<string | null> {
  const row = db().prepare(`SELECT event_id FROM idempotency WHERE idempotency_key = ?`).get(key) as
    { event_id: string } | undefined;
  return row?.event_id ?? null;
}

export async function setIdempotencyKey(key: string, eventId: string): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + IDEMPOTENCY_TTL_SECONDS;
  db().prepare(`INSERT OR REPLACE INTO idempotency (idempotency_key, event_id, ttl) VALUES (?, ?, ?)`)
    .run(key, eventId, ttl);
}

// ============ Rate Limiting ============

/** Rate limit window: 1 hour in seconds */
const RATE_LIMIT_WINDOW_SECONDS = 3600;

/** Max requests per IP per hour */
const RATE_LIMIT_MAX_REQUESTS = 10;

/**
 * Check and increment rate limit for an IP address.
 * Returns true if the request is allowed, false if rate limited.
 */
export async function checkRateLimit(ip: string): Promise<{ allowed: boolean; remaining: number }> {
  return checkRateLimitCustom(ip, RATE_LIMIT_MAX_REQUESTS);
}

/** Configurable rate limiter with custom key prefix and max requests */
export async function checkRateLimitCustom(
  key: string,
  maxRequests: number
): Promise<{ allowed: boolean; remaining: number }> {
  const pk = `RATELIMIT#${key}`;
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % RATE_LIMIT_WINDOW_SECONDS);
  const ttl = windowStart + RATE_LIMIT_WINDOW_SECONDS + 60;

  // A row from an earlier window restarts at 1, as the DynamoDB conditional put did.
  const row = db().prepare(`INSERT INTO rate_limit (pk, count, window_start, ttl) VALUES (?, 1, ?, ?)
    ON CONFLICT (pk) DO UPDATE SET
      count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
      window_start = excluded.window_start, ttl = excluded.ttl
    RETURNING count`).get(pk, windowStart, ttl) as { count: number };

  return { allowed: row.count <= maxRequests, remaining: Math.max(0, maxRequests - row.count) };
}

// ============ Library ============

function toLibrary(row: Record<string, unknown>): LibraryEntryRecord {
  return {
    id: row.id as string,
    version: row.version as number,
    type: row.type as string,
    tags: JSON.parse(row.tags as string) as string[],
    appVersion: row.appVersion as string,
    data: row.data as string,
    dataHash: row.dataHash as string,
    deviceId: row.deviceId as string,
    downloads: row.downloads as number,
    flagCount: row.flagCount as number,
    hasThumbnailFull: !!row.hasThumbnailFull,
    hasThumbnailCompact: !!row.hasThumbnailCompact,
    createdAt: row.createdAt as string,
  };
}

function libraryRows(sql: string, ...params: Array<string | number>): LibraryEntryRecord[] {
  return (db().prepare(sql).all(...params) as Array<Record<string, unknown>>).map(toLibrary);
}

export async function putLibraryEntry(record: LibraryEntryRecord): Promise<void> {
  db().prepare(`INSERT OR REPLACE INTO library
    (id, version, type, tags, appVersion, data, dataHash, deviceId, downloads, flagCount,
     hasThumbnailFull, hasThumbnailCompact, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    record.id, record.version, record.type, JSON.stringify(record.tags), record.appVersion, record.data,
    record.dataHash, record.deviceId, record.downloads ?? 0, record.flagCount ?? 0,
    record.hasThumbnailFull ? 1 : 0, record.hasThumbnailCompact ? 1 : 0, record.createdAt);
}

export async function getLibraryEntry(id: string): Promise<LibraryEntryRecord | null> {
  return libraryRows(`SELECT * FROM library WHERE id = ?`, id)[0] ?? null;
}

export async function deleteLibraryEntry(id: string, deviceId: string): Promise<boolean> {
  return Number(db().prepare(`DELETE FROM library WHERE id = ? AND deviceId = ?`).run(id, deviceId).changes) > 0;
}

export async function incrementLibraryDownloads(id: string): Promise<number> {
  const row = db().prepare(`UPDATE library SET downloads = downloads + 1 WHERE id = ? RETURNING downloads`)
    .get(id) as { downloads: number } | undefined;
  if (!row) {
    // Same signal the DynamoDB attribute_exists(id) condition gave the handler.
    const error = new Error('The conditional request failed');
    error.name = 'ConditionalCheckFailedException';
    throw error;
  }
  return row.downloads;
}

export async function incrementLibraryFlags(id: string): Promise<void> {
  db().prepare(`UPDATE library SET flagCount = flagCount + 1 WHERE id = ?`).run(id);
}

export async function queryLibraryByDataHash(dataHash: string): Promise<LibraryEntryRecord[]> {
  return libraryRows(`SELECT * FROM library WHERE dataHash = ? LIMIT 1`, dataHash);
}

export async function queryLibraryByType(type: string): Promise<LibraryEntryRecord[]> {
  return libraryRows(`SELECT * FROM library WHERE type = ? ORDER BY createdAt DESC`, type);
}

export async function queryLibraryByDevice(deviceId: string): Promise<LibraryEntryRecord[]> {
  return libraryRows(`SELECT * FROM library WHERE deviceId = ? ORDER BY createdAt DESC`, deviceId);
}

/** Log a library entry deletion for incremental sync. TTL: 30 days. */
export async function logLibraryDeletion(entryId: string): Promise<void> {
  const now = new Date().toISOString();
  const ttl = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
  db().prepare(`INSERT OR REPLACE INTO library_deletions (sk, entryId, deletedAt, ttl) VALUES (?, ?, ?, ?)`)
    .run(`${now}#${entryId}`, entryId, now, ttl);
}

/** Query deletion log for entries deleted after a given timestamp. */
export async function queryLibraryDeletionsSince(since: string): Promise<string[]> {
  return (db().prepare(`SELECT entryId FROM library_deletions WHERE sk > ? ORDER BY sk`).all(since) as
    Array<{ entryId: string }>).map(r => r.entryId);
}

export async function scanLibraryEntries(): Promise<LibraryEntryRecord[]> {
  return libraryRows(`SELECT * FROM library`);
}

// ============ Device State ============

/** Get cached device state (isAwake) */
export async function getDeviceState(deviceId: string): Promise<{ isAwake: boolean } | null> {
  const row = db().prepare(`SELECT isAwake FROM device_state WHERE device_id = ?`).get(deviceId) as
    { isAwake: number } | undefined;
  return row ? { isAwake: !!row.isAwake } : null;
}

/** Update cached device state */
export async function putDeviceState(deviceId: string, isAwake: boolean): Promise<void> {
  db().prepare(`INSERT OR REPLACE INTO device_state (device_id, isAwake, last_updated) VALUES (?, ?, ?)`)
    .run(deviceId, isAwake ? 1 : 0, new Date().toISOString());
}

// ============ FCM Tokens ============

/** TTL for FCM tokens: 90 days */
const FCM_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Store or refresh an FCM token for a device */
export async function putFcmToken(
  deviceId: string,
  fcmToken: string,
  platform: 'android' | 'ios'
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + FCM_TOKEN_TTL_SECONDS;
  db().prepare(`INSERT OR REPLACE INTO fcm_tokens (device_id, fcm_token, platform, last_updated, ttl)
    VALUES (?, ?, ?, ?, ?)`).run(deviceId, fcmToken, platform, new Date().toISOString(), ttl);
}

/** Get all FCM tokens for a device */
export async function getFcmTokensByDevice(deviceId: string): Promise<Array<{ fcm_token: string; platform: string }>> {
  return db().prepare(`SELECT fcm_token, platform FROM fcm_tokens WHERE device_id = ?`).all(deviceId) as
    Array<{ fcm_token: string; platform: string }>;
}

/** Delete a specific FCM token (e.g., when FCM reports it invalid) */
export async function deleteFcmToken(deviceId: string, fcmToken: string): Promise<void> {
  db().prepare(`DELETE FROM fcm_tokens WHERE device_id = ? AND fcm_token = ?`).run(deviceId, fcmToken);
}
