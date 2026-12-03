// One-shot import of DynamoDB scan output into the SQLite database.
//
//   aws dynamodb scan --table-name decenza-shotmap-library --output json > library.json
//   (same for library-deletions, fcm-tokens, device-state, cities)
//   DATA_DIR=/opt/decenza/data node import-aws.mjs <dir-with-those-json-files>
//
// Re-running is safe: every row is an upsert. Shot history is a clean cut
// (docs/HETZNER_MIGRATION.md) and is not imported.
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { closeDb, db, putCity, putDeviceState, putLibraryEntry } from '../shared/db.js';
import type { LibraryEntryRecord } from '../shared/types.js';

type AttributeValue = Record<string, unknown>;

/** DynamoDB JSON ({"S": "x"}, {"N": "1"}, ...) to plain values. */
function unmarshall(value: AttributeValue): unknown {
  const [type, v] = Object.entries(value)[0];
  switch (type) {
    case 'S': return v;
    case 'N': return Number(v);
    case 'BOOL': return v;
    case 'NULL': return null;
    case 'SS': return v;
    case 'NS': return (v as string[]).map(Number);
    case 'L': return (v as AttributeValue[]).map(unmarshall);
    case 'M': return item(v as Record<string, AttributeValue>);
    default: throw new Error(`Unsupported DynamoDB type ${type}`);
  }
}

function item(raw: Record<string, AttributeValue>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, unmarshall(v)]));
}

function scan(dir: string, name: string): Array<Record<string, unknown>> {
  const path = join(dir, `${name}.json`);
  if (!existsSync(path)) {
    console.log(`${name}: no export file, skipped`);
    return [];
  }
  const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { Items: Array<Record<string, AttributeValue>> };
  return parsed.Items.map(item);
}

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node import-aws.mjs <export-dir>');
  process.exit(2);
}

const library = scan(dir, 'library');
for (const row of library) await putLibraryEntry(row as unknown as LibraryEntryRecord);
console.log(`library: ${library.length}`);

const deletions = scan(dir, 'library-deletions');
for (const row of deletions) {
  db().prepare(`INSERT OR REPLACE INTO library_deletions (sk, entryId, deletedAt, ttl) VALUES (?, ?, ?, ?)`)
    .run(row.sk as string, row.entryId as string, row.deletedAt as string, row.ttl as number);
}
console.log(`library-deletions: ${deletions.length}`);

const tokens = scan(dir, 'fcm-tokens');
for (const row of tokens) {
  db().prepare(`INSERT OR REPLACE INTO fcm_tokens (device_id, fcm_token, platform, last_updated, ttl) VALUES (?, ?, ?, ?, ?)`)
    .run(row.device_id as string, row.fcm_token as string, row.platform as string,
      row.last_updated as string, row.ttl as number);
}
console.log(`fcm-tokens: ${tokens.length}`);

const states = scan(dir, 'device-state');
for (const row of states) await putDeviceState(row.device_id as string, !!row.isAwake);
console.log(`device-state: ${states.length}`);

const cities = scan(dir, 'cities');
for (const row of cities) {
  putCity({ city: row.city as string, country_code: row.country_code as string, lat: row.lat as number,
    lon: row.lon as number, ...(row.population != null ? { population: row.population as number } : {}) });
}
console.log(`cities: ${cities.length}`);

closeDb();
