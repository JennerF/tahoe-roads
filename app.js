import { fetchLive, STATUS, rankOf } from './lib/caltrans.js';

const HOURS = 168; // reach in each direction
const CRUISE_MPH = 55;
const SLOW_MPH = 30; // in snow or chain control
const LAKE_ROUTES = [
  { id: 'SR-89', mpMin: 30, mpMax: 86 },
  { id: 'SR-267', mpMin: 0, mpMax: 12 },
  { id: 'SR-28', mpMin: 0, mpMax: 12 },
];

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tipAttr = (html) => `data-tip="${esc(html)}"`;

const S = {
  routeId: localStorage.getItem('route') || 'I-80',
  dir: localStorage.getItem('dir') || 'E',
  view: localStorage.getItem('view') || 'moment', // 'moment' or 'drive'
  zoom: localStorage.getItem('zoom') || 'day', // snowfall grid: 'day' or 'weeks'
  lead: Number(localStorage.getItem('lead') || 0), // hours from home to the route start
  offset: 0, // hours from now; 0 means live
  base: Math.floor(Date.now() / 3600e3) * 3600, // epoch second of the current hour
  cfg: null,
  live: null,
  liveSource: '',
  history: [], // snapshots, oldest first
  index: null,
  weather: null,
  alerts: {},
  days: [],
  worstCache: new Map(),
  mountainOnly: true,
};

// ---------- time helpers ----------
const TZ = 'America/Los_Angeles';
const fmtFull = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtHour = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric' });
const fmtDate = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'short', day: 'numeric' });
const fmtDow = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' });
const fmtNum = new Intl.DateTimeFormat('en-US', { timeZone: TZ, day: 'numeric' });
const fmtKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtClock = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const fmtH = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' });
const full = (t) => fmtFull.format(t * 1000);
const hourLabel = (t) => fmtHour.format(t * 1000);
const clock = (t) => fmtClock.format(t * 1000);
const pacificHour = (t) => Number(fmtH.format(t * 1000)) % 24;
const shortHour = (h) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`;
const nowSec = () => Date.now() / 1000;
const timeAt = (offset) => (offset === 0 ? nowSec() : S.base + offset * 3600);
const selectedTime = () => timeAt(S.offset);

function relative(offset) {
  if (offset === 0) return '';
  const h = Math.abs(offset);
  const d = Math.round(h / 2.4) / 10;
  const txt = h < 24 ? `${h} hour${h === 1 ? '' : 's'}` : `${d} day${d === 1 ? '' : 's'}`;
  return offset < 0 ? `${txt} ago` : `${txt} from now`;
}

// Calendar days (Pacific time) covered by the ±7 day window.
function buildDays() {
  const map = new Map();
  for (let o = -HOURS; o <= HOURS; o++) {
    const t = S.base + o * 3600;
    const key = fmtKey.format(t * 1000);
    if (!map.has(key)) map.set(key, { key, t, min: o, max: o, hours: new Map() });
    const d = map.get(key);
    d.max = o;
    d.hours.set(pacificHour(t), o);
  }
  S.days = [...map.values()];
}
const dayOf = (offset) => S.days.find((d) => offset >= d.min && offset <= d.max);

// ---------- status helpers ----------
const CLASS_BY_RANK = ['good', 'warning', 'serious', 'critical', 'critical', 'closed'];
const statusClass = (s) => (s === '?' || s === undefined ? 'unknown' : CLASS_BY_RANK[rankOf(s)] || 'unknown');
const statusShort = (s) => (STATUS[s] ? STATUS[s].short : 'No data');
const statusLabel = (s) => (STATUS[s] ? STATUS[s].label : 'No data for this time');
const pill = (s) => `<span class="pill s-${statusClass(s)}">${esc(statusShort(s))}</span>`;

const route = () => S.cfg.routes.find((r) => r.id === S.routeId);
// Waypoints in driving order: the start of the drive comes first.
const driveOrder = (r) => (S.dir === 'E' ? r.waypoints : [...r.waypoints].reverse());
const summitOf = (r) => [...r.waypoints].sort((a, b) => b.elev - a.elev)[0];

// ---------- loading ----------
async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function loadLive() {
  try {
    S.live = await fetchLive();
    S.liveSource = 'Caltrans';
  } catch (err) {
    console.warn('Caltrans feeds failed, using last saved copy', err);
    S.live = await getJson('data/latest.json');
    S.liveSource = 'saved copy';
  }
  S.liveById = new Map(S.live.cc.map((r) => [r.id, r]));
}

async function loadHistory() {
  try {
    S.index = await getJson('data/index.json');
    const days = S.index.days.slice(-9);
    const logs = await Promise.all(days.map((d) => getJson(`data/history/${d}.json`).catch(() => [])));
    S.history = logs.flat().sort((a, b) => a.t - b.t);
  } catch (err) {
    console.warn('No recorded history yet', err);
    S.history = [];
  }
}

async function loadWeather() {
  const pts = S.cfg.routes.flatMap((r) => r.waypoints.map((w) => ({ ...w, key: `${r.id}|${w.name}` })));
  const q = new URLSearchParams({
    latitude: pts.map((p) => p.lat).join(','),
    longitude: pts.map((p) => p.lon).join(','),
    elevation: pts.map((p) => Math.round(p.elev * 0.3048)).join(','), // metres
    hourly: 'temperature_2m,snowfall,rain,wind_gusts_10m',
    past_days: 8,
    forecast_days: 9,
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'inch',
    timeformat: 'unixtime',
    timezone: 'GMT',
  });
  try {
    const data = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
    const list = Array.isArray(data) ? data : [data];
    S.weather = new Map(pts.map((p, i) => [p.key, list[i].hourly]));
  } catch (err) {
    console.warn('Weather failed', err);
  }
}

async function loadAlerts() {
  for (const r of S.cfg.routes) {
    const top = summitOf(r);
    try {
      const data = await getJson(`https://api.weather.gov/alerts/active?point=${top.lat},${top.lon}`);
      S.alerts[r.id] = data.features.map((f) => f.properties).map((p) => ({
        event: p.event,
        headline: p.headline,
        start: Date.parse(p.onset || p.effective) / 1000,
        end: Date.parse(p.ends || p.expires) / 1000,
        link: `https://forecast.weather.gov/MapClick.php?lat=${top.lat}&lon=${top.lon}`,
      }));
    } catch (err) {
      console.warn('Alerts failed', err);
    }
  }
}

// Weather for waypoint `w` on route `r` at time t, or null.
function wx(r, w, t) {
  const h = S.weather && S.weather.get(`${r.id}|${w.name}`);
  if (!h) return null;
  const i = Math.round((t - h.time[0]) / 3600);
  if (i < 0 || i >= h.time.length || h.temperature_2m[i] === null) return null;
  return { temp: h.temperature_2m[i], snow: h.snowfall[i] || 0, rain: h.rain[i] || 0, gust: h.wind_gusts_10m[i] };
}

// ---------- state at a point in time ----------
function snapshotAt(t) {
  for (let i = S.history.length - 1; i >= 0; i--) if (S.history[i].t <= t) return S.history[i];
  return null;
}

// Returns { mode, get(id) -> status code or undefined, lcs }.
function stateAt(offset) {
  const t = timeAt(offset);
  if (offset === 0) return { mode: 'live', t, get: (id) => S.liveById.get(id)?.status, lcs: S.live.lcs.filter((c) => !c.done) };
  if (offset > 0) return { mode: 'forecast', t, get: () => undefined, lcs: S.live.lcs.filter((c) => !c.done) };
  const snap = snapshotAt(t);
  if (snap) return { mode: 'recorded', t, get: (id) => snap.cc[id], lcs: snap.lcs };
  // Before our first snapshot. A checkpoint's current status still applies to
  // any time after Caltrans last changed it.
  return {
    mode: 'inferred',
    t,
    get: (id) => {
      const r = S.liveById.get(id);
      return r && r.since && r.since <= t ? r.status : undefined;
    },
    lcs: S.live.lcs,
  };
}

const closuresAt = (st, routeId, dir) => st.lcs
  .filter((c) => c.route === routeId && (!dir || !'EWNS'.includes(c.dir) || c.dir === dir || c.dir === ''))
  .filter((c) => c.start <= st.t && (c.end === null || c.end >= st.t))
  .sort((a, b) => (dir === 'W' ? b.mp0 - a.mp0 : a.mp0 - b.mp0));

// Checkpoints on one route and direction. Caltrans lists several records per
// checkpoint: one for cars and extras for trucks.
function checkpoints(routeId, dir) {
  const groups = new Map();
  for (const r of S.live.cc) {
    if (r.route !== routeId || (dir && r.dir !== dir)) continue;
    const key = `${r.mp}|${r.dir}`;
    if (!groups.has(key)) {
      groups.set(key, {
        mp: r.mp, dir: r.dir, elev: r.elev, recs: [],
        name: r.name.replace(/,?\s*\([^)]*holding only[^)]*\)/i, ''),
        holdingOnly: /holding only/i.test(r.name),
      });
    }
    groups.get(key).recs.push(r);
  }
  return [...groups.values()].sort((a, b) => a.mp - b.mp);
}

// The status a car driver faces at a checkpoint, plus whether trucks are restricted.
function carStatus(cp, get) {
  const known = cp.recs.map((r) => get(r.id)).filter((s) => s !== undefined);
  if (!known.length) return { status: undefined, truck: false };
  const car = known.filter((s) => !STATUS[s]?.truck).sort((a, b) => rankOf(b) - rankOf(a))[0];
  return { status: car || 'R-0', truck: known.some((s) => STATUS[s]?.truck) };
}

// Splits the route into stretches of one status. A checkpoint's status applies
// from that checkpoint to the next one in the direction of travel.
function segments(r, dir, cps, st) {
  const east = dir === 'E';
  const order = east ? cps : [...cps].reverse();
  const segs = [];
  let pos = east ? r.mpMin : r.mpMax;
  let cur = st.mode === 'forecast' ? '?' : 'R-0';
  let startName = 'the start of the route';
  const close = (to, nextName) => {
    const a = Math.max(r.mpMin, Math.min(pos, to));
    const b = Math.min(r.mpMax, Math.max(pos, to));
    if (b > a) segs.push({ a, b, status: cur, startName, endName: nextName });
    pos = to;
  };
  for (const cp of order) {
    let { status } = carStatus(cp, st.get);
    if (cp.holdingOnly && rankOf(status) < 4) continue; // only matters when holding traffic
    if (status === undefined) status = '?';
    close(cp.mp, cp.name);
    cur = status;
    startName = cp.name;
  }
  close(east ? r.mpMax : r.mpMin, 'the end of the route');
  // Merge neighbours with the same status.
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && last.status === s.status) {
      last.a = Math.min(last.a, s.a); last.b = Math.max(last.b, s.b); last.endName = s.endName;
    } else merged.push({ ...s });
  }
  return merged;
}

const worstOf = (segs) => {
  const known = segs.filter((s) => s.status !== '?');
  if (!known.length) return undefined;
  const worst = [...known].sort((a, b) => rankOf(b.status) - rankOf(a.status))[0].status;
  // With gaps in the record, "clear" is not a safe answer. A control we do
  // know about still stands as a lower bound.
  if (known.length < segs.length && rankOf(worst) === 0) return undefined;
  return worst;
};

// Worst chain control on the current route at an hour offset. Cached per render.
function worstAt(offset) {
  if (!S.worstCache.has(offset)) {
    const r = route();
    S.worstCache.set(offset, worstOf(segments(r, S.dir, checkpoints(r.id, S.dir), stateAt(offset))));
  }
  return S.worstCache.get(offset);
}

// ---------- the drive ----------
// When you would reach each waypoint if you left at the selected time.
// Returns [{ w, t, slow }] in driving order.
function drivePlan(r, offset) {
  const st = stateAt(offset);
  const wps = driveOrder(r);
  const segs = segments(r, S.dir, checkpoints(r.id, S.dir), st);
  let t = st.t + (S.dir === 'E' ? S.lead * 3600 : 0);
  const plan = [{ w: wps[0], t, slow: false }];
  for (let i = 1; i < wps.length; i++) {
    const miles = Math.abs(wps[i].mp - wps[i - 1].mp);
    const mid = (wps[i].mp + wps[i - 1].mp) / 2;
    const seg = segs.find((s) => mid >= s.a && mid <= s.b);
    const snowing = (wx(r, wps[i - 1], t)?.snow || 0) >= 0.1;
    const slow = snowing || (seg && rankOf(seg.status) >= 1);
    t += (miles / (slow ? SLOW_MPH : CRUISE_MPH)) * 3600;
    plan.push({ w: wps[i], t, slow });
  }
  return plan;
}

// The time that matters at each waypoint: arrival time in drive view, the
// selected time otherwise.
function timeLookup(r, offset) {
  if (S.view !== 'drive') {
    const t = timeAt(offset);
    return { plan: null, at: () => t };
  }
  const plan = drivePlan(r, offset);
  const byName = new Map(plan.map((p) => [p.w.name, p.t]));
  return { plan, at: (w) => byName.get(w.name) };
}

// ---------- rendering: time bar ----------
function renderTime() {
  const st = stateAt(S.offset);
  const when = S.offset === 0 ? full(st.t) : hourLabel(st.t);
  $('timeLabel').textContent = S.view === 'drive' ? `Leave ${when}` : when;
  const names = { live: 'Live', recorded: 'Recorded', inferred: 'Partly known', forecast: 'Forecast' };
  $('modeChip').textContent = names[st.mode];
  $('timeRel').textContent = relative(S.offset);
  for (const b of $('viewButtons').children) b.setAttribute('aria-pressed', b.dataset.view === S.view);
  renderCalendar();
  renderDriveBar();
}

function renderCalendar() {
  const r = route();
  const top = summitOf(r);
  const sel = dayOf(S.offset);
  const today = dayOf(0);

  $('days').innerHTML = S.days.map((d) => {
    let snow = 0;
    let worst;
    for (const o of d.hours.values()) {
      snow += wx(r, top, S.base + o * 3600)?.snow || 0;
      if (o > 0) continue;
      const s = worstAt(o);
      if (s !== undefined && (worst === undefined || rankOf(s) > rankOf(worst))) worst = s;
    }
    const tipText = `<b>${esc(fmtDate.format(d.t * 1000))}</b>` +
      (snow >= 0.1 ? `${snow.toFixed(1)} in of snow at ${esc(top.name)}` : `No snow at ${esc(top.name)}`) +
      (worst !== undefined ? `<br>Worst chain control: ${esc(statusShort(worst))}` : '');
    return `<button class="day${d === today ? ' today' : ''}" data-day="${d.key}" aria-pressed="${d === sel}" ${tipAttr(tipText)}>
      <span class="dow">${d === today ? 'Today' : esc(fmtDow.format(d.t * 1000))}</span>
      <span class="num">${esc(fmtNum.format(d.t * 1000))}</span>
      <span class="snow">${snow >= 0.1 ? `❄ ${snow.toFixed(snow < 10 ? 1 : 0)}″` : ''}</span>
      ${worst !== undefined ? `<span class="dot s-${statusClass(worst)}"></span>` : ''}
    </button>`;
  }).join('');

  let cells = '';
  for (let h = 0; h < 24; h++) {
    const o = sel.hours.get(h);
    if (o === undefined) { cells += `<button class="hour" disabled>${shortHour(h)}</button>`; continue; }
    const cls = snowClass(wx(r, top, S.base + o * 3600)?.snow || 0);
    cells += `<button class="hour${o === 0 ? ' now' : ''}" data-o="${o}" aria-pressed="${o === S.offset}">${o === 0 ? 'now' : shortHour(h)}` +
      `${cls ? `<i style="background:var(--snow${cls})"></i>` : ''}</button>`;
  }
  $('hours').innerHTML = cells;
  // Keep the selected day in view when the chip row scrolls sideways.
  const chip = $('days').querySelector('[aria-pressed="true"]');
  const rowEl = $('days');
  if (chip && (chip.offsetLeft < rowEl.scrollLeft || chip.offsetLeft + chip.offsetWidth > rowEl.scrollLeft + rowEl.clientWidth)) {
    rowEl.scrollLeft = chip.offsetLeft - rowEl.clientWidth / 2 + chip.offsetWidth / 2;
  }
}

function renderDriveBar() {
  const bar = $('driveBar');
  bar.hidden = S.view !== 'drive';
  if (bar.hidden) return;
  const r = route();
  const plan = drivePlan(r, S.offset);
  const top = plan.find((p) => p.w === summitOf(r));
  $('leadLabel').hidden = S.dir !== 'E';
  $('leadPlace').textContent = plan[0].w.name;
  $('lead').value = String(S.lead);
  const stops = [plan[0], top, plan[plan.length - 1]].filter((p, i, a) => p && a.indexOf(p) === i);
  $('driveLine').innerHTML = stops.map((p) => `${esc(p.w.name)} <b>${esc(clock(p.t))}</b>`).join(' → ') +
    ` <span class="muted">· assumes ${CRUISE_MPH} mph, ${SLOW_MPH} mph in snow or chain control</span>`;
}

function renderAlerts() {
  const t = selectedTime();
  const list = (S.alerts[S.routeId] || []).filter((a) => (S.offset === 0 ? true : a.start <= t && t <= a.end));
  $('alerts').innerHTML = list.map((a) => `
    <div class="alert"><strong>⚠ ${esc(a.event)}</strong>
    <span class="small">${esc(a.headline || '')} <a href="${esc(a.link)}" target="_blank" rel="noopener">Forecast details</a></span></div>`).join('');
}

// ---------- rendering: summary ----------
function weatherLine(r, look) {
  const rows = r.waypoints.map((w) => ({ w, x: wx(r, w, look.at(w)) })).filter((o) => o.x);
  if (!rows.length) return null;
  const top = summitOf(r);
  const summit = wx(r, top, look.at(top));
  const snowiest = [...rows].sort((a, b) => b.x.snow - a.x.snow)[0];
  const arrive = (w) => (look.plan ? ` when you get there (${clock(look.at(w))})` : '');
  const parts = [];
  if (snowiest.x.snow > 0) parts.push(`Snow is heaviest at ${snowiest.w.name}${arrive(snowiest.w)}: ${snowiest.x.snow.toFixed(1)} in/hr.`);
  else if (rows.some((o) => o.x.rain > 0)) parts.push(look.plan ? 'Rain along the drive, no snow.' : 'Rain on the route, no snow.');
  else parts.push(look.plan ? 'No snow or rain along the drive.' : 'No snow or rain on the route.');
  if (summit) parts.push(`${top.name}${look.plan ? ` at ${clock(look.at(top))}` : ''}: ${Math.round(summit.temp)}°F, gusts ${Math.round(summit.gust)} mph.`);
  return { text: parts.join(' '), snow: snowiest.x.snow, where: snowiest.w.name };
}

function renderSummary() {
  const r = route();
  const st = stateAt(S.offset);
  const look = timeLookup(r, S.offset);
  const cps = checkpoints(r.id, S.dir);
  const segs = segments(r, S.dir, cps, st);
  const worst = worstOf(segs);
  const weather = weatherLine(r, look);
  const closures = closuresAt(st, r.id, S.dir).filter((c) => c.mp0 >= r.mpMin - 2 && c.mp0 <= r.mpMax + 2);
  const fullClosures = closures.filter((c) => c.type === 'Full');
  const bullets = [];
  let badge;
  let title;

  if (st.mode === 'forecast') {
    badge = { cls: 'unknown', text: 'Forecast' };
    title = weather && weather.snow > 0
      ? `Snow forecast at ${weather.where}. Expect chain controls.`
      : (look.plan ? 'No snow forecast along the drive.' : 'No snow forecast on the route at this hour.');
    bullets.push('Caltrans does not forecast chain controls. The strip below is grey for future times.');
  } else {
    badge = { cls: statusClass(worst), text: statusShort(worst) };
    title = worst === undefined ? 'No chain control data for this time' : statusLabel(worst);
    if (rankOf(worst) === 0) title = 'No chain controls for cars';
    for (const s of segs.filter((x) => rankOf(x.status) > 0)) {
      bullets.push(`${pill(s.status)} from ${esc(s.startName)} to ${esc(s.endName)}, ${Math.round(s.b - s.a)} miles.`);
    }
    if (segs.some((s) => s.status === '?')) bullets.push('Some checkpoints have no record for this time. Those stretches are grey.');
    if (cps.some((cp) => carStatus(cp, st.get).truck)) bullets.push('Truck restrictions are in effect.');
    if (look.plan) bullets.push('Chain controls are shown as of the time you leave. They can change while you drive.');
  }
  for (const c of fullClosures) bullets.push(`<b>Full closure</b> near ${esc(c.near || c.from)}: ${esc(c.work)}.`);
  const lane = closures.length - fullClosures.length;
  if (lane) bullets.push(`${lane} lane closure${lane === 1 ? '' : 's'} ${st.mode === 'forecast' ? 'scheduled' : 'in effect'}. See Details.`);
  if (weather) bullets.push(esc(weather.text) + (S.offset < 0 ? ' <span class="muted">(modeled)</span>' : ''));

  $('summary').innerHTML = `
    <div class="badge s-${badge.cls}">${esc(badge.text)}</div>
    <div><h2>${esc(r.id)} ${S.dir === 'E' ? 'eastbound' : 'westbound'}: ${esc(title)}</h2>
    <ul>${bullets.map((b) => `<li>${b}</li>`).join('')}</ul></div>`;
}

// ---------- rendering: route strip ----------
function renderStrip() {
  const r = route();
  const st = stateAt(S.offset);
  const look = timeLookup(r, S.offset);
  const cps = checkpoints(r.id, S.dir);
  const segs = segments(r, S.dir, cps, st);
  const closures = closuresAt(st, r.id, S.dir);
  const box = $('strip');
  const W = Math.max(780, box.clientWidth);
  const L = 14;
  const R = 14;
  // The drive always runs left to right, so westbound mirrors the map.
  const east = S.dir === 'E';
  const x = (mp) => {
    const f = (mp - r.mpMin) / (r.mpMax - r.mpMin);
    return L + (east ? f : 1 - f) * (W - L - R);
  };
  const wps = driveOrder(r);
  const extra = look.plan ? 14 : 0; // room for the arrival-time line
  const P0 = 74 + extra; // top of elevation profile
  const P1 = 168 + extra; // bottom of profile
  const maxElev = 8000;
  const y = (elev) => P1 - (elev / maxElev) * (P1 - P0);
  const BAND = P1 + 4;
  const BH = 20;
  const CL = BAND + BH + 12;
  const H = CL + 26;
  let g = '';

  // Elevation profile
  const pts = r.profile.map(([mp, e]) => `${x(mp).toFixed(1)},${y(e).toFixed(1)}`);
  g += `<polygon points="${x(r.profile[0][0])},${P1} ${pts.join(' ')} ${x(r.profile[r.profile.length - 1][0])},${P1}" fill="var(--profile)"/>`;
  g += `<polyline points="${pts.join(' ')}" fill="none" stroke="var(--axis)" stroke-width="1.5"/>`;

  // Waypoints with weather for the selected time, or for the arrival time
  wps.forEach((w, i) => {
    const tw = look.at(w);
    const wxNow = wx(r, w, tw);
    const cx = x(w.mp);
    const nameY = i % 2 ? 26 : 12;
    g += `<line x1="${cx}" x2="${cx}" y1="${nameY + 4}" y2="${y(w.elev)}" stroke="var(--grid)"/>`;
    g += `<circle cx="${cx}" cy="${y(w.elev)}" r="3" fill="var(--ink2)"/>`;
    const anchor = i === 0 ? 'start' : i === wps.length - 1 ? 'end' : 'middle';
    const tx = i === 0 ? cx - 4 : i === wps.length - 1 ? cx + 4 : cx;
    let tip = `<b>${esc(w.name)}</b>${w.elev.toLocaleString()} ft${look.plan ? `<br>You arrive ${esc(full(tw))}` : ''}`;
    let line = look.plan ? `<tspan x="${tx}" dy="0" style="fill:var(--accent);font-weight:600">${esc(clock(tw).replace(/ ([AP])M/, (m, c) => c.toLowerCase()))}</tspan>` : '';
    if (wxNow) {
      tip += `<br>${Math.round(wxNow.temp)}°F, gusts ${Math.round(wxNow.gust)} mph<br>Snow ${wxNow.snow.toFixed(2)} in/hr, rain ${wxNow.rain.toFixed(2)} in/hr`;
      line += `<tspan x="${tx}" dy="${look.plan ? 13 : 0}">${Math.round(wxNow.temp)}°</tspan>` +
        (wxNow.snow > 0 ? `<tspan x="${tx}" dy="13" font-weight="600">❄ ${wxNow.snow.toFixed(1)}″</tspan>` : wxNow.rain > 0 ? `<tspan x="${tx}" dy="13">rain</tspan>` : '');
    }
    g += `<g ${tipAttr(tip)}><rect x="${cx - 30}" y="0" width="60" height="${68 + extra}" fill="transparent"/>
      <text x="${tx}" y="${nameY}" text-anchor="${anchor}" font-weight="600">${esc(w.name)}</text>
      <text class="sec" y="44" text-anchor="${anchor}">${line}</text></g>`;
  });

  // Condition band
  for (const s of segs) {
    const x0 = Math.min(x(s.a), x(s.b));
    const w = Math.max(1, Math.abs(x(s.b) - x(s.a)) - 2);
    const tip = `<b>${esc(statusLabel(s.status))}</b>${esc(s.startName)} to ${esc(s.endName)}<br>${Math.round(s.b - s.a)} miles`;
    g += `<rect ${tipAttr(tip)} x="${x0 + 1}" y="${BAND}" width="${w}" height="${BH}" rx="3" class="f-${statusClass(s.status)}"/>`;
    if (w > 54) {
      const cls = statusClass(s.status);
      const fill = cls === 'unknown' ? 'var(--ink2)' : cls === 'closed' ? 'var(--surface)' : ['warning', 'serious'].includes(cls) ? '#0b0b0b' : '#fff';
      const text = s.status === '?' && st.mode === 'forecast' ? 'Not forecast' : statusShort(s.status);
      g += `<text x="${x0 + w / 2}" y="${BAND + 14}" text-anchor="middle" style="fill:${fill};font-weight:600;pointer-events:none">${esc(text)}</text>`;
    }
  }

  // Checkpoints
  for (const cp of cps) {
    if (cp.mp < r.mpMin || cp.mp > r.mpMax) continue;
    const cs = carStatus(cp, st.get);
    if (cp.holdingOnly && rankOf(cs.status) < 4) continue;
    const since = st.mode === 'live' ? cp.recs.map((q) => q.since).filter(Boolean).sort((a, b) => b - a)[0] : null;
    const tip = `<b>${esc(cp.name)}</b>${esc(statusLabel(cs.status))}${cs.truck ? '<br>Truck restrictions in effect' : ''}` +
      `<br>${cp.elev?.toLocaleString()} ft${since ? `<br>Last change ${esc(full(since))}` : ''}`;
    g += `<circle ${tipAttr(tip)} cx="${x(cp.mp)}" cy="${BAND + BH + 1}" r="4" class="f-${statusClass(cs.status)}" stroke="var(--surface)" stroke-width="2"/>`;
  }

  // Closures
  for (const c of closures) {
    const a = Math.min(c.mp0, c.mp1 ?? c.mp0);
    const b = Math.max(c.mp0, c.mp1 ?? c.mp0);
    if (b < r.mpMin || a > r.mpMax) continue;
    const xa = x(Math.max(a, r.mpMin));
    const xb = x(Math.min(b, r.mpMax));
    const x0 = Math.min(xa, xb);
    const w = Math.max(8, Math.abs(xb - xa));
    g += `<rect ${tipAttr(closureTip(c))} x="${x0}" y="${CL}" width="${w}" height="8" rx="2" fill="${c.type === 'Full' ? 'var(--closed)' : 'var(--ink2)'}"/>`;
  }
  g += `<text class="sec" x="${L}" y="${H - 2}">${closures.length ? 'Bars above mark closures. Hover for details.' : 'No closures on this route at this time.'}</text>`;
  g += `<text class="sec" x="${W - R}" y="${H - 2}" text-anchor="end">direction of travel →</text>`;

  box.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Route conditions in driving order, left to right">${g}</svg>`;
  $('stripTitle').textContent = `${r.label}: ${wps[0].name} to ${wps[wps.length - 1].name}`;
  $('stripNote').textContent = `The drive runs left to right, so ${east ? 'west' : 'east'} is on the left. ` +
    (look.plan ? 'Blue times show when you reach each place. Weather is for that time. ' : 'Weather is for the selected time. ') +
    'The colored band is chain control for cars. Dots are checkpoints.';
}

function closureTip(c) {
  const when = `${full(c.start)} to ${c.end ? full(c.end) : 'further notice'}`;
  return `<b>${esc(c.type)} closure: ${esc(c.work)}</b>${esc(c.from)}${c.to && c.to !== c.from ? ` to ${esc(c.to)}` : ''}` +
    `<br>Lanes closed: ${esc(c.lanes)} of ${esc(c.total)}<br>${esc(when)}${c.onScene ? '<br>Crew on scene' : ''}`;
}

// ---------- rendering: snowfall grid ----------
const snowClass = (v) => (v >= 1 ? 5 : v >= 0.5 ? 4 : v >= 0.25 ? 3 : v >= 0.1 ? 2 : v > 0 ? 1 : 0);
const TL = { gutter: 124, right: 10, top: 36, rowH: 16, gap: 2 };

function renderTimeline() {
  const r = route();
  const box = $('timeline');
  const W = Math.max(780, box.clientWidth);
  const day = dayOf(S.offset);
  const dayZoom = S.zoom === 'day';
  // Day zoom shows the selected day plus a few hours of the next, so a late
  // departure still has room for its drive line.
  const o0 = dayZoom ? day.min : -HOURS;
  const o1 = dayZoom ? Math.min(HOURS, day.max + 6) : HOURS;
  const pickMax = dayZoom ? day.max : HOURS;
  const cols = o1 - o0 + 1;
  const cw = (W - TL.gutter - TL.right) / cols;
  const colX = (offset) => TL.gutter + (offset - o0) * cw;
  const rows = driveOrder(r);
  TL.rowH = dayZoom ? 22 : 16;
  const H = TL.top + rows.length * (TL.rowH + TL.gap) + 4;
  Object.assign(TL, { cw, W, H, o0, dayKey: day.key });
  let g = '';

  // Runs of equal value become one rectangle.
  const runs = (valueAt, draw) => {
    let start = o0;
    let cur = valueAt(o0);
    for (let o = o0 + 1; o <= o1 + 1; o++) {
      const v = o > o1 ? Symbol('end') : valueAt(o);
      if (v !== cur) { if (cur) draw(cur, start, o); start = o; cur = v; }
    }
  };

  // Time axis
  const every = cw >= 30 ? 1 : cw >= 15 ? 2 : 3;
  for (let o = o0; o <= o1; o++) {
    const t = S.base + o * 3600;
    const h = pacificHour(t);
    if (h === 0) g += `<line x1="${colX(o)}" x2="${colX(o)}" y1="14" y2="${H}" stroke="${dayZoom ? 'var(--axis)' : 'var(--grid)'}"/>`;
    if (dayZoom) {
      if (h === 0 && o > o0) g += `<text x="${colX(o) + 3}" y="11" font-weight="600">${esc(fmtDow.format(t * 1000))}</text>`;
      else if (h % every === 0) g += `<text class="sec" x="${colX(o) + cw / 2}" y="11" text-anchor="middle">${shortHour(h)}</text>`;
    } else if (h === 0 && colX(o) < W - 40) {
      g += `<text class="sec" x="${colX(o) + 3}" y="11">${esc(fmtDow.format(t * 1000))} ${esc(fmtNum.format(t * 1000))}</text>`;
    }
  }

  // Chain control history row
  g += `<text class="sec" x="${TL.gutter - 8}" y="28" text-anchor="end">Chain control</text>`;
  runs(
    (o) => (o > 0 ? null : statusClass(worstAt(o))),
    (cls, a, b) => { g += `<rect x="${colX(a)}" y="18" width="${(b - a) * cw}" height="12" class="f-${cls}"/>`; },
  );

  // Snowfall rows
  rows.forEach((w, i) => {
    const yy = TL.top + i * (TL.rowH + TL.gap);
    g += `<text x="${TL.gutter - 8}" y="${yy + TL.rowH / 2 + 4}" text-anchor="end">${esc(w.name)}</text>`;
    g += `<rect x="${TL.gutter}" y="${yy}" width="${cols * cw}" height="${TL.rowH}" fill="var(--page)"/>`;
    runs(
      (o) => snowClass(wx(r, w, S.base + o * 3600)?.snow || 0),
      (cls, a, b) => { g += `<rect x="${colX(a)}" y="${yy}" width="${(b - a) * cw}" height="${TL.rowH}" fill="var(--snow${cls})"/>`; },
    );
  });

  // Hours past the selected day are dimmed: they are context, not choices.
  if (dayZoom && o1 > day.max) {
    g += `<rect x="${colX(day.max + 1)}" y="14" width="${(o1 - day.max) * cw}" height="${H - 14}" fill="var(--surface)" opacity="0.55" pointer-events="none"/>`;
  }
  // Now marker and selection cursor
  if (o0 <= 0 && o1 >= 0) g += `<line x1="${colX(0.5)}" x2="${colX(0.5)}" y1="14" y2="${H}" stroke="var(--ink2)" stroke-dasharray="3 3"/>`;
  g += '<g id="cursor" pointer-events="none"></g>';
  box.innerHTML = `<svg id="tlsvg" width="${W}" height="${H}" role="img" aria-label="Hourly snowfall by place" style="cursor:pointer;touch-action:none">${g}</svg>`;
  updateCursor();

  for (const b of $('zoomButtons').children) b.setAttribute('aria-pressed', b.dataset.zoom === S.zoom);
  $('tlNote').textContent = 'Each row is a place on the route, in driving order from the top. ' +
    (S.view === 'drive'
      ? 'The line shows your drive: it slants right because you reach each place later. Click or drag to change when you leave.'
      : 'The line marks the selected time. Click or drag to change it.') +
    ' The top row shows the worst chain control on record for each past hour.';

  const svg = $('tlsvg');
  const offsetFrom = (ev) => {
    const px = ev.clientX - svg.getBoundingClientRect().left;
    return Math.floor((px - TL.gutter) / cw) + o0;
  };
  let dragging = false;
  const pick = (ev) => setOffset(Math.max(o0, Math.min(pickMax, offsetFrom(ev))));
  svg.addEventListener('pointerdown', (ev) => { dragging = true; svg.setPointerCapture(ev.pointerId); pick(ev); });
  svg.addEventListener('pointerup', () => { dragging = false; });
  svg.addEventListener('pointermove', (ev) => {
    if (dragging) pick(ev);
    const o = Math.max(o0, Math.min(o1, offsetFrom(ev)));
    const py = ev.clientY - svg.getBoundingClientRect().top;
    const w = rows[Math.floor((py - TL.top) / (TL.rowH + TL.gap))];
    const t = S.base + o * 3600;
    let html = `<b>${esc(hourLabel(t))}</b>`;
    if (w) {
      const v = wx(r, w, t);
      html += esc(w.name) + (v ? `<br>Snow ${v.snow.toFixed(2)} in/hr<br>${Math.round(v.temp)}°F, gusts ${Math.round(v.gust)} mph` : '<br>No weather data');
    } else if (o <= 0) {
      html += esc(statusLabel(worstAt(o)));
    }
    showTip(html, ev.clientX, ev.clientY);
  });
  svg.addEventListener('pointerleave', hideTip);
}

// A vertical line for one moment. A slanted line through the rows for a drive.
function updateCursor() {
  const c = $('cursor');
  if (!c) return;
  const r = route();
  const half = S.offset === 0 ? 0 : 0.5; // "now" is an instant; other picks are whole hours
  const X = (t) => TL.gutter + ((t - S.base) / 3600 - TL.o0 + half) * TL.cw;
  const x0 = X(selectedTime());
  let g = '';
  if (S.view === 'drive') {
    const plan = drivePlan(r, S.offset);
    const pts = plan.map((p, i) => [X(p.t), TL.top + i * (TL.rowH + TL.gap) + TL.rowH / 2]);
    const path = [[x0, 14], ...pts].map((p) => p.map((n) => n.toFixed(1)).join(',')).join(' ');
    g += `<polyline points="${path}" fill="none" stroke="var(--surface)" stroke-width="6" stroke-linejoin="round"/>`;
    g += `<polyline points="${path}" fill="none" stroke="var(--ink)" stroke-width="2" stroke-linejoin="round"/>`;
    for (const [px, py] of pts) g += `<circle cx="${px.toFixed(1)}" cy="${py}" r="4" fill="var(--ink)" stroke="var(--surface)" stroke-width="2"/>`;
  } else {
    g += `<line x1="${x0}" x2="${x0}" y1="14" y2="${TL.H}" stroke="var(--ink)" stroke-width="2"/>`;
  }
  g += `<path d="M${x0 - 5} 6 L${x0 + 5} 6 L${x0} 14 Z" fill="var(--ink)"/>`;
  c.innerHTML = g;
}

// ---------- rendering: cameras ----------
function cameraList() {
  const r = route();
  return S.live.cctv
    .filter((c) => c.route === r.id && c.mp >= r.mpMin && c.mp <= r.mpMax)
    .filter((c) => !S.mountainOnly || c.elev >= 3000)
    .sort((a, b) => (S.dir === 'E' ? a.mp - b.mp : b.mp - a.mp));
}

function renderCameras() {
  $('cameras').innerHTML = cameraList().map((c) => `
    <a class="cam" href="${esc(c.page || c.img)}" target="_blank" rel="noopener" data-cam="${esc(c.id)}">
      <img loading="lazy" alt="${esc(c.name)}">
      <div><b>${esc(c.name.replace(/^Hwy \d+ at /, ''))}</b><span class="muted">${c.elev?.toLocaleString()} ft · <span class="age"></span></span></div>
    </a>`).join('') || '<p class="muted">No cameras match.</p>';
  updateCameras();
}

// Caltrans keeps 12 older frames per camera, 15 minutes apart. That covers the
// last 3 hours. Outside that window we show the live frame and say so.
function updateCameras() {
  const ageMin = (nowSec() - selectedTime()) / 60;
  const byId = new Map(S.live.cctv.map((c) => [c.id, c]));
  let archived = false;
  for (const el of $('cameras').querySelectorAll('[data-cam]')) {
    const c = byId.get(el.dataset.cam);
    let src = `${c.img}?t=${Math.floor(Date.now() / 300e3)}`;
    let label = 'live';
    const i = Math.round(ageMin / c.refMinutes) - 1;
    if (S.offset < 0 && i >= 0 && i < c.refs.length) {
      src = c.refs[i];
      label = `${(i + 1) * c.refMinutes} min ago`;
      archived = true;
    }
    const img = el.querySelector('img');
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
    el.querySelector('.age').textContent = label;
  }
  $('camNote').textContent = S.offset === 0 || archived
    ? 'Click a camera to open its Caltrans page with live video.'
    : 'Caltrans keeps camera frames for 3 hours only. These are live frames, not frames from the selected time.';
}

// ---------- rendering: details ----------
function renderDetails() {
  const r = route();
  const st = stateAt(S.offset);
  const closures = closuresAt(st, r.id, S.dir);
  $('closureSummary').textContent = `Closures ${st.mode === 'forecast' ? 'scheduled' : 'in effect'} at this time (${closures.length})`;
  $('closures').innerHTML = closures.length ? `<table><tr><th>Where</th><th>What</th><th>Lanes</th><th>When</th></tr>${closures.map((c) => `
    <tr><td>${esc(c.from)}${c.to && c.to !== c.from ? ` to ${esc(c.to)}` : ''}<br><span class="muted">${esc(c.near)}</span></td>
    <td>${esc(c.type)}: ${esc(c.work)}${c.onScene ? '<br><span class="muted">Crew on scene</span>' : ''}</td>
    <td>${esc(c.lanes)} of ${esc(c.total)}</td>
    <td>${esc(full(c.start))}<br>to ${c.end ? esc(full(c.end)) : 'further notice'}</td></tr>`).join('')}</table>`
    : '<p class="muted small">None.</p>';

  const cpRows = (routeId, dir, lo, hi) => checkpoints(routeId, dir)
    .filter((cp) => cp.mp >= lo && cp.mp <= hi)
    .sort((a, b) => (dir === 'W' ? b.mp - a.mp : a.mp - b.mp))
    .map((cp) => {
      const cs = carStatus(cp, st.get);
      const since = st.mode === 'live' ? cp.recs.filter((q) => q.status === cs.status).map((q) => q.since).filter(Boolean)[0] : null;
      return `<tr><td>${esc(cp.name)}</td><td>${esc(cp.dir)}</td><td>${cp.elev?.toLocaleString()} ft</td>
        <td>${pill(cs.status)}${cs.truck ? ' <span class="muted">+ trucks</span>' : ''}</td><td class="muted">${since ? esc(full(since)) : ''}</td></tr>`;
    }).join('');
  const head = '<tr><th>Checkpoint</th><th>Dir</th><th>Elevation</th><th>Status</th><th>Since</th></tr>';
  $('checkpoints').innerHTML = `<table>${head}${cpRows(r.id, S.dir, r.mpMin, r.mpMax)}</table>`;
  $('lake').innerHTML = LAKE_ROUTES.map((lr) => `<h2 style="margin-top:12px">${lr.id}</h2><table>${head}${cpRows(lr.id, null, lr.mpMin, lr.mpMax)}</table>`).join('');

  const signs = S.live.cms
    .filter((m) => m.route === r.id && m.dir === S.dir && m.mp >= r.mpMin && m.mp <= r.mpMax)
    .sort((a, b) => (S.dir === 'E' ? a.mp - b.mp : b.mp - a.mp));
  $('signSummary').textContent = `Highway signs, live only (${signs.length})`;
  $('signs').innerHTML = signs.length ? `<table><tr><th>Sign</th><th>Message</th><th>Since</th></tr>${signs.map((m) => `
    <tr><td>${esc(m.name.replace(/^\d+\s*-\s*/, ''))}</td><td class="sign">${m.pages.map((p) => p.map(esc).join('<br>')).join('<hr>')}</td>
    <td class="muted">${m.since ? esc(full(m.since)) : ''}</td></tr>`).join('')}</table>` : '<p class="muted small">No signs showing a message.</p>';
}

function renderLegends() {
  const items = [['good', 'No controls'], ['warning', 'R-1'], ['serious', 'R-2'], ['critical', 'R-3 or traffic held'], ['closed', 'Closed'], ['unknown', 'No data or forecast']];
  $('statusLegend').innerHTML = items.map(([c, l]) => `<span><i class="s-${c}"></i>${l}</span>`).join('');
  const snow = ['under 0.1', '0.1 to 0.25', '0.25 to 0.5', '0.5 to 1', '1 or more'];
  $('snowLegend').innerHTML = `<span>Snowfall, inches per hour:</span>${snow.map((l, i) => `<span><i style="background:var(--snow${i + 1})"></i>${l}</span>`).join('')}`;
}

function renderStatusLine() {
  const first = S.history[0];
  const hist = first
    ? `History holds ${S.history.length} snapshot${S.history.length === 1 ? '' : 's'}, starting ${full(first.t)}.`
    : 'No history recorded yet. Run the scraper to start.';
  $('dataStatus').textContent = `Current conditions loaded from ${S.liveSource} at ${full(S.live.t)}. ${hist}`;
}

// ---------- wiring ----------
function renderControls() {
  $('routeButtons').innerHTML = S.cfg.routes.map((r) => `<button data-route="${esc(r.id)}">${esc(r.id)} · ${esc(r.dest)}</button>`).join('');
  for (const b of $('routeButtons').children) b.setAttribute('aria-pressed', b.dataset.route === S.routeId);
  for (const b of $('dirButtons').children) b.setAttribute('aria-pressed', b.dataset.dir === S.dir);
}

// Things that depend on the selected time only.
function renderTimeDependent() {
  renderTime();
  renderAlerts();
  renderSummary();
  renderStrip();
  if (S.zoom === 'day' && TL.dayKey !== dayOf(S.offset).key) renderTimeline();
  else updateCursor();
  updateCameras();
  renderDetails();
}

function renderAll() {
  S.worstCache.clear();
  renderControls();
  renderTimeline();
  renderCameras();
  renderTimeDependent();
  renderStatusLine();
}

function setOffset(v) {
  const next = Math.max(-HOURS, Math.min(HOURS, Math.round(v)));
  if (next === S.offset) return;
  S.offset = next;
  renderTimeDependent();
}

function setPref(key, value) {
  S[key] = value;
  localStorage.setItem(key === 'routeId' ? 'route' : key, value);
  renderAll();
}

const tip = $('tip');
function showTip(html, cx, cy) {
  tip.innerHTML = html;
  tip.hidden = false;
  const w = tip.offsetWidth;
  tip.style.left = `${Math.min(window.innerWidth - w - 8, cx + 14)}px`;
  tip.style.top = `${cy + 16}px`;
}
function hideTip() { tip.hidden = true; }
document.addEventListener('mousemove', (ev) => {
  const el = ev.target.closest && ev.target.closest('[data-tip]');
  if (el) showTip(el.dataset.tip, ev.clientX, ev.clientY);
  else if (!ev.target.closest || !ev.target.closest('#tlsvg')) hideTip();
});

$('nowButton').addEventListener('click', () => setOffset(0));
$('days').addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-day]');
  if (!el) return;
  const d = S.days.find((x) => x.key === el.dataset.day);
  // Keep the hour of day when it exists on the new day.
  const hour = pacificHour(S.base + S.offset * 3600);
  const o = d.hours.get(hour);
  setOffset(o !== undefined ? o : (hour < 12 ? d.min : d.max));
});
$('hours').addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-o]');
  if (el) setOffset(Number(el.dataset.o));
});
document.addEventListener('keydown', (ev) => {
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === 'ArrowLeft') setOffset(S.offset - (ev.shiftKey ? 24 : 1));
  else if (ev.key === 'ArrowRight') setOffset(S.offset + (ev.shiftKey ? 24 : 1));
  else return;
  ev.preventDefault();
});
$('viewButtons').addEventListener('click', (ev) => { if (ev.target.dataset.view) setPref('view', ev.target.dataset.view); });
$('zoomButtons').addEventListener('click', (ev) => { if (ev.target.dataset.zoom) setPref('zoom', ev.target.dataset.zoom); });
$('lead').addEventListener('change', (ev) => setPref('lead', Number(ev.target.value)));
$('routeButtons').addEventListener('click', (ev) => { if (ev.target.dataset.route) setPref('routeId', ev.target.dataset.route); });
$('dirButtons').addEventListener('click', (ev) => { if (ev.target.dataset.dir) setPref('dir', ev.target.dataset.dir); });
$('mountainOnly').addEventListener('change', (ev) => { S.mountainOnly = ev.target.checked; renderCameras(); });
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { renderStrip(); renderTimeline(); }, 150); });

async function refresh() {
  const selected = S.base + S.offset * 3600;
  S.base = Math.floor(Date.now() / 3600e3) * 3600;
  // Keep the same clock hour selected when the current hour rolls over.
  if (S.offset !== 0) S.offset = Math.max(-HOURS, Math.min(HOURS, Math.round((selected - S.base) / 3600)));
  buildDays();
  await Promise.all([loadLive(), loadHistory()]);
  renderAll();
}

async function start() {
  try {
    S.cfg = await getJson('route.json');
    if (!S.cfg.routes.some((r) => r.id === S.routeId)) S.routeId = S.cfg.routes[0].id;
    buildDays();
    renderLegends();
    await Promise.all([loadLive(), loadHistory()]);
    renderAll();
    // Weather and alerts arrive after the road data, then fill in.
    loadWeather().then(renderAll);
    loadAlerts().then(renderAlerts);
    setInterval(refresh, 5 * 60e3);
    setInterval(() => loadWeather().then(renderAll), 60 * 60e3);
  } catch (err) {
    console.error(err);
    $('summary').innerHTML = `<div><h2>Could not load road data</h2><p class="muted">${esc(err.message)}</p></div>`;
  }
}
start();
