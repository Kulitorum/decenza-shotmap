import { getShotsSince } from '../shared/db.js';
import { putPublicJson } from '../shared/storage.js';

interface ShotRecord {
  pk: string;
  sk: string;
  city: string;
  country_code: string;
  lat: number;
  lon: number;
  profile?: string;
  beverage_type?: string;
  event_id: string;
  ts: number; // Unix timestamp in milliseconds
}

export async function handler(): Promise<void> {
  const now = Date.now();
  const twentyFourHoursAgo = now - 24 * 60 * 60 * 1000;

  const shots = getShotsSince(twentyFourHoursAgo, 1000) as ShotRecord[];

  // Already limited to 24 hours, newest first, capped at 1000 shots
  const filteredShots = shots;

  // Transform to minimal format: just coords and age in minutes
  const publicShots = filteredShots.map(s => ({
    lat: s.lat,
    lon: s.lon,
    age: Math.round((now - s.ts) / 60000), // age in minutes
  }));

  // Calculate top 10 profiles
  const profileCounts = new globalThis.Map<string, number>();
  for (const s of filteredShots) {
    const profile = s.profile || 'Unknown';
    profileCounts.set(profile, (profileCounts.get(profile) || 0) + 1);
  }
  const topProfiles = Array.from(profileCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  const output = {
    generated_at: new Date(now).toISOString(),
    shots: publicShots,
    top_profiles: topProfiles,
  };

  // Caddy serves this file with Cache-Control: public, max-age=30
  await putPublicJson('api/shots-latest.json', JSON.stringify(output));

  console.log(`Exported ${publicShots.length} shots`);
}
