// Shared by the browser (app.js) and the Node scraper (scripts/scrape.mjs).
// Fetches Caltrans District 3 feeds and reduces them to small, flat records.

export const FEED_BASE = 'https://cwwp2.dot.ca.gov/data/d3';
export const FEEDS = {
  cc: `${FEED_BASE}/cc/ccStatusD03.json`, // chain controls
  lcs: `${FEED_BASE}/lcs/lcsStatusD03.json`, // lane closures
  cctv: `${FEED_BASE}/cctv/cctvStatusD03.json`, // cameras
  cms: `${FEED_BASE}/cms/cmsStatusD03.json`, // message signs
};

// Routes we keep. Everything else in District 3 is dropped.
export const CORRIDOR = new Set(['I-80', 'US-50', 'SR-89', 'SR-267', 'SR-28']);

// Chain control codes, ordered from mildest to most severe for a passenger car.
// MAX and TTA only restrict trucks, so they rank with "no controls" for cars.
export const STATUS = {
  'R-0': { rank: 0, label: 'No chain controls', short: 'Clear' },
  MAX: { rank: 0, label: 'Trucks: maximum chains', short: 'Trucks only', truck: true },
  TTA: { rank: 0, label: 'Trucks with trailers turned around', short: 'Trucks only', truck: true },
  'R-1': { rank: 1, label: 'R-1: chains or snow tires required', short: 'R-1' },
  'R-2': { rank: 2, label: 'R-2: chains required unless 4WD/AWD with snow tires', short: 'R-2' },
  'R-3': { rank: 3, label: 'R-3: chains required on all vehicles', short: 'R-3' },
  HT: { rank: 4, label: 'Traffic held at checkpoint', short: 'Held' },
  RC: { rank: 5, label: 'Road closed', short: 'Closed' },
};
export const rankOf = (s) => (STATUS[s] ? STATUS[s].rank : -1);

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const isTrue = (v) => String(v).toLowerCase() === 'true';

// Caltrans gives some timestamps as Pacific wall-clock time with no offset.
const pacificFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
export function pacificToEpoch(date, time) {
  if (!date || !time) return null;
  const asUtc = Date.parse(`${date}T${time}Z`);
  if (Number.isNaN(asUtc)) return null;
  // Try both possible offsets and keep the one that round-trips.
  for (const hours of [8, 7]) {
    const guess = asUtc + hours * 3600e3;
    const p = Object.fromEntries(pacificFmt.formatToParts(guess).map((x) => [x.type, x.value]));
    if (`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}` === `${date}T${time}`) {
      return Math.round(guess / 1000);
    }
  }
  return Math.round((asUtc + 8 * 3600e3) / 1000);
}

function baseLocation(loc) {
  return {
    route: loc.route,
    dir: (loc.direction || '').charAt(0).toUpperCase(),
    name: (loc.locationName || '').trim(),
    mp: num(loc.milepost),
    lat: num(loc.latitude),
    lon: num(loc.longitude),
    elev: num(loc.elevation),
  };
}

export function normalizeCC(raw) {
  return raw.data
    .map((d) => d.cc)
    .filter((r) => CORRIDOR.has(r.location.route) && isTrue(r.inService))
    .map((r) => ({
      id: r.index,
      ...baseLocation(r.location),
      status: r.statusData.status,
      since: pacificToEpoch(r.statusData.statusTimestamp.statusDate, r.statusData.statusTimestamp.statusTime),
    }))
    .filter((r) => r.mp !== null);
}

export function normalizeLCS(raw) {
  return raw.data
    .map((d) => d.lcs)
    .filter((r) => CORRIDOR.has(r.location.begin.beginRoute))
    // Ramp and rest-area closures do not block the through route.
    .filter((r) => ['Mainline', 'Conventional Hwy', 'Connector'].includes(r.closure.facility))
    .filter((r) => !isTrue(r.closure.code1022.isCode1022)) // 10-22 means cancelled
    .map((r) => {
      const b = r.location.begin;
      const e = r.location.end;
      const c = r.closure;
      const t = c.closureTimestamp;
      return {
        id: r.index,
        route: b.beginRoute,
        dir: (r.location.travelFlowDirection || '').charAt(0).toUpperCase(),
        from: (b.beginLocationName || '').trim(),
        to: (e.endLocationName || '').trim(),
        near: (b.beginNearbyPlace || '').trim(),
        mp0: num(b.beginMilepost),
        mp1: num(e.endMilepost),
        start: num(t.closureStartEpoch),
        end: isTrue(t.isClosureEndIndefinite) ? null : num(t.closureEndEpoch),
        type: c.typeOfClosure, // Lane | Full | One-Way Traffic
        work: c.typeOfWork,
        lanes: c.lanesClosed,
        total: c.totalExistingLanes,
        delay: c.estimatedDelay,
        // 10-97 means the crew reported on scene; 10-98 means the crew is done.
        onScene: isTrue(c.code1097.isCode1097) && !isTrue(c.code1098.isCode1098),
        done: isTrue(c.code1098.isCode1098),
      };
    })
    .filter((r) => r.mp0 !== null && r.start !== null);
}

export function normalizeCCTV(raw) {
  return raw.data
    .map((d) => d.cctv)
    .filter((r) => CORRIDOR.has(r.location.route) && isTrue(r.inService))
    .map((r) => {
      const s = r.imageData.static;
      const img = s.currentImageURL || '';
      const slug = (img.match(/\/image\/([^/]+)\//) || [])[1];
      const refs = [];
      for (let i = 1; i <= 12; i++) {
        const key = i === 1 ? 'referenceImage1UpdateAgoURL' : `referenceImage${i}UpdatesAgoURL`;
        if (s[key]) refs.push(s[key]);
      }
      return {
        id: r.index,
        ...baseLocation(r.location),
        img,
        refs, // refs[i] is the image from (i + 1) * refMinutes ago
        refMinutes: num(s.referenceImageUpdateFrequency) || 15,
        stream: r.imageData.streamingVideoURL || '',
        page: slug ? `https://cwwp2.dot.ca.gov/vm/loc/d3/${slug}.htm` : '',
      };
    })
    .filter((r) => r.mp !== null && r.img);
}

export function normalizeCMS(raw) {
  return raw.data
    .map((d) => d.cms)
    .filter((r) => CORRIDOR.has(r.location.route) && isTrue(r.inService))
    .map((r) => {
      const m = r.message;
      const page = (p, n) => [1, 2, 3].map((i) => (p[`phase${n}Line${i}`] || '').trim()).filter(Boolean);
      return {
        id: r.index,
        ...baseLocation(r.location),
        pages: [page(m.phase1, 1), page(m.phase2, 2)].filter((p) => p.length),
        since: pacificToEpoch(m.messageTimestamp.messageDate, m.messageTimestamp.messageTime),
      };
    })
    .filter((r) => r.mp !== null && r.pages.length);
}

const NORMALIZERS = { cc: normalizeCC, lcs: normalizeLCS, cctv: normalizeCCTV, cms: normalizeCMS };

async function fetchFeed(name, attempt = 0) {
  try {
    const res = await fetch(FEEDS[name], { cache: 'no-store' });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return NORMALIZERS[name](await res.json());
  } catch (err) {
    if (attempt < 2) return fetchFeed(name, attempt + 1);
    throw err;
  }
}

// Returns { t, cc, lcs, cctv, cms }. `t` is the fetch time in epoch seconds.
export async function fetchLive(names = Object.keys(FEEDS)) {
  const parts = await Promise.all(names.map((n) => fetchFeed(n)));
  const out = { t: Math.round(Date.now() / 1000) };
  names.forEach((n, i) => { out[n] = parts[i]; });
  return out;
}

// The slim record the scraper stores for history. Camera and sign data are
// left out: cameras rarely change and signs change too often.
export function toSnapshot(live) {
  const cc = {};
  for (const r of live.cc) cc[r.id] = r.status;
  const lcs = [...live.lcs].sort((a, b) => (a.id < b.id ? -1 : 1));
  return { t: live.t, cc, lcs };
}
