// Builds route.json: for each route, the weather waypoints and an elevation
// profile. Positions come from Caltrans feed records, which carry a milepost,
// coordinates and elevation. Run once, or again after editing WAYPOINTS:
//   node scripts/build-route.mjs
import { writeFileSync } from 'node:fs';
import { fetchLive } from '../lib/caltrans.js';

const ROUTES = [
  {
    id: 'I-80',
    label: 'I-80 over Donner Summit',
    dest: 'Truckee / North Lake',
    mpMin: 100,
    mpMax: 208,
    waypoints: [
      ['Roseville', 107.2], ['Auburn', 120], ['Colfax', 134.7], ['Alta', 146.1],
      ['Nyack', 156.2], ['Cisco Grove', 164.6], ['Kingvale', 170.5],
      ['Donner Summit', 176.3], ['Truckee', 184.8], ['Floriston', 197.8],
    ],
  },
  {
    id: 'US-50',
    label: 'US-50 over Echo Summit',
    dest: 'South Lake Tahoe',
    mpMin: 25,
    mpMax: 108.5,
    waypoints: [
      ['Folsom', 27], ['Placerville', 48.7], ['Pollock Pines', 59.8], ['Riverton', 66.6],
      ['Kyburz', 78], ['Strawberry', 86.1], ['Echo Summit', 95], ['South Lake Tahoe', 104],
    ],
  },
];

const live = await fetchLive();
const out = { generated: new Date().toISOString(), routes: [] };

for (const route of ROUTES) {
  // Every feed record on this route is an anchor point: milepost -> position.
  const anchors = [...live.cc, ...live.cctv, ...live.cms]
    .filter((r) => r.route === route.id && r.lat && r.lon && r.elev !== null)
    .sort((a, b) => a.mp - b.mp);

  const at = (mp) => {
    let lo = anchors[0];
    let hi = anchors[anchors.length - 1];
    for (const a of anchors) {
      if (a.mp <= mp) lo = a;
      if (a.mp >= mp) { hi = a; break; }
    }
    const f = hi.mp === lo.mp ? 0 : Math.min(1, Math.max(0, (mp - lo.mp) / (hi.mp - lo.mp)));
    const mix = (k) => lo[k] + (hi[k] - lo[k]) * f;
    return { lat: +mix('lat').toFixed(4), lon: +mix('lon').toFixed(4), elev: Math.round(mix('elev')) };
  };

  // One profile point per distinct milepost, inside the displayed range.
  const profile = [];
  for (const a of anchors) {
    if (a.mp < route.mpMin || a.mp > route.mpMax) continue;
    const last = profile[profile.length - 1];
    if (last && a.mp - last[0] < 0.4) continue;
    profile.push([+a.mp.toFixed(2), a.elev]);
  }

  out.routes.push({
    id: route.id,
    label: route.label,
    dest: route.dest,
    mpMin: route.mpMin,
    mpMax: route.mpMax,
    waypoints: route.waypoints.map(([name, mp]) => ({ name, mp, ...at(mp) })),
    profile,
  });
}

writeFileSync(new URL('../route.json', import.meta.url), JSON.stringify(out, null, 1));
for (const r of out.routes) {
  console.log(r.id, `${r.profile.length} profile points`);
  for (const w of r.waypoints) console.log(' ', w.name.padEnd(18), w.mp, w.lat, w.lon, `${w.elev} ft`);
}
