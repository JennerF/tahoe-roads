# Tahoe road conditions

A static site that shows chain controls, closures, weather and webcams along
I-80 and US-50 to Lake Tahoe. A time slider moves 7 days back and 7 days ahead.

## How it works

- **Now.** The browser reads Caltrans District 3 feeds directly: chain
  controls, lane closures, cameras and message signs.
- **Past.** Caltrans publishes the current state only. `scripts/scrape.mjs`
  runs every 10 minutes in GitHub Actions and saves a snapshot to
  `data/history/` whenever chain controls or closures change. History starts
  the day the scraper starts.
- **Future.** Caltrans schedules closures in advance, so those show. Nobody
  forecasts chain controls, so the site shows forecast snowfall instead.
- **Weather.** Open-Meteo supplies hourly temperature, snow, rain and wind for
  each waypoint, past and future, in one request. The National Weather Service
  supplies active alerts.

## Run locally

    python3 -m http.server 8765     # then open http://localhost:8765
    node scripts/scrape.mjs         # record one snapshot

## Deploy

1. Push this folder to a public GitHub repository.
2. Settings → Pages → deploy from the `main` branch, root folder.

The workflow in `.github/workflows/scrape.yml` then records history on its own.

## Change the route

Edit the waypoint lists in `scripts/build-route.mjs`, then run
`node scripts/build-route.mjs` to rebuild `route.json`.

## Files

| File | Purpose |
|---|---|
| `index.html`, `style.css`, `app.js` | The site |
| `lib/caltrans.js` | Feed fetch and cleanup, shared by site and scraper |
| `route.json` | Waypoints and elevation profile per route |
| `scripts/scrape.mjs` | Snapshot recorder |
| `data/` | Recorded snapshots |
