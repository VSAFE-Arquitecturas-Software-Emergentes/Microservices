import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { root } from './lib.mjs';

const planPath = process.argv[2];
const connectionString = process.env.VSAFE_STUDY_SOURCE_DATABASE_URL;
if (!planPath || !connectionString) {
  throw new Error(
    'Set VSAFE_STUDY_SOURCE_DATABASE_URL and pass the approved corridor study plan JSON',
  );
}
const { reference, from, through, heldOutSector, corridors } = JSON.parse(
  (await readFile(planPath, 'utf8')).replace(/^\uFEFF/, ''),
);
if (
  typeof reference !== 'string' ||
  typeof heldOutSector !== 'string' ||
  !Array.isArray(corridors) ||
  !Number.isFinite(Date.parse(from)) ||
  !Number.isFinite(Date.parse(through)) ||
  Date.parse(from) >= Date.parse(through) ||
  Date.parse(through) > Date.now()
) {
  throw new Error('INVALID_STUDY_PLAN');
}
const client = new pg.Client({ connectionString });
await client.connect();
try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows } = await client.query(
    `
    SELECT envelope#>'{payload,incident}' AS incident,published_at
    FROM outbox
    WHERE event_type='IncidentPublished' AND envelope->>'source'='incident-reporting'
      AND published_at BETWEEN $1 AND $2 AND envelope#>>'{payload,incident,demo}'='false'
      AND (envelope#>>'{payload,incident,validUntil}')::timestamptz > published_at
    ORDER BY published_at,event_id
    LIMIT 150001`,
    [from, through],
  );
  if (!rows.length) throw new Error('NO_OBSERVED_REPORTS_IN_STUDY_PERIOD');
  if (rows.length > 150000) throw new Error('STUDY_TOO_LARGE');
  const dataset = {
    source: 'observed-vsafe-published-reports',
    reference,
    from: new Date(from).toISOString(),
    through: new Date(through).toISOString(),
    heldOutSector,
    corridors,
    incidents: rows.map(({ incident: i, published_at }) => ({
      id: i.id,
      category: i.category,
      location: i.location,
      observedAt: i.observedAt,
      publishedAt: published_at.toISOString(),
      validUntil: i.validUntil,
    })),
  };
  const directory = path.join(root, '.local', 'datasets');
  await mkdir(directory, { recursive: true });
  const destination = path.join(directory, `live-study-${Date.now()}.json`);
  await writeFile(destination, JSON.stringify(dataset, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(JSON.stringify({ observedReports: rows.length, destination }));
} finally {
  await client.query('ROLLBACK').catch(() => {});
  await client.end();
}
