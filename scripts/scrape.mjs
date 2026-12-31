// Records Caltrans chain controls and closures so the site can look back in time.
// Caltrans only publishes the current state, so this script saves a snapshot
// whenever that state changes.
//
//   node scripts/scrape.mjs
//
// Output:
//   data/latest.json            full current state (site fallback if Caltrans is down)
//   data/history/YYYY-MM-DD.json  array of snapshots for that UTC day
//   data/index.json             list of day files plus last-checked time
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fetchLive, toSnapshot } from '../lib/caltrans.js';

const DATA = new URL('../data/', import.meta.url);
const HEARTBEAT_SECONDS = 3600;

const readJson = (url, fallback) => (existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : fallback);
const writeJson = (url, value) => writeFileSync(url, JSON.stringify(value));
const sameState = (a, b) => JSON.stringify([a.cc, a.lcs]) === JSON.stringify([b.cc, b.lcs]);

mkdirSync(new URL('history/', DATA), { recursive: true });

const live = await fetchLive();
const snap = toSnapshot(live);
const day = new Date(snap.t * 1000).toISOString().slice(0, 10);

const index = readJson(new URL('index.json', DATA), { days: [], checked: 0, changed: 0 });
const dayUrl = new URL(`history/${day}.json`, DATA);
const dayLog = readJson(dayUrl, []);

// Compare with the last snapshot on record, which may be in an earlier day file.
let previous = dayLog[dayLog.length - 1];
if (!previous && index.days.length) {
  const lastDay = readJson(new URL(`history/${index.days[index.days.length - 1]}.json`, DATA), []);
  previous = lastDay[lastDay.length - 1];
}

const changed = !previous || !sameState(previous, snap);
// Each day file starts with a full snapshot so the site can read one day alone.
const firstOfDay = dayLog.length === 0;

if (changed || firstOfDay) {
  dayLog.push(snap);
  writeJson(dayUrl, dayLog);
  writeJson(new URL('latest.json', DATA), live);
  if (!index.days.includes(day)) index.days.push(day);
  index.days.sort();
  if (changed) index.changed = snap.t;
}

// With no change, only touch index.json once an hour. That keeps the commit
// count down while still showing that the scraper is alive.
if (changed || firstOfDay || snap.t - index.checked >= HEARTBEAT_SECONDS) {
  index.checked = snap.t;
  writeJson(new URL('index.json', DATA), index);
}

const active = live.cc.filter((r) => r.status !== 'R-0').length;
console.log(
  `${new Date(snap.t * 1000).toISOString()} ` +
  `${live.cc.length} checkpoints (${active} with controls), ${live.lcs.length} closures. ` +
  (changed ? 'State changed: snapshot saved.' : firstOfDay ? 'New day: snapshot saved.' : 'No change.'),
);
