const { coordinate } = require("./geo");

const LTA_URL = "https://datamall2.mytransport.sg/ltaodataservice/BusStops";
const PAGE = 500;
const MAX_PAGES = 30;
const PAGE_TIMEOUT = 8000;
const REFRESH = 24 * 3600 * 1000;
const RETRY = 60_000;
const STALE_RETRY = 10 * 60_000;
const STOP_CODE = /^\d{5}$/;
const WORDS = /[a-z0-9]+/g;
const EARTH = 6_371_000;
const TRIP_RADIUS = 500;
const TRIP_NEAREST = 8;

async function fetchBusStops(accountKey, fetcher = fetch) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await fetcher(`${LTA_URL}?$skip=${page * PAGE}`, {
      headers: { AccountKey: accountKey, accept: "application/json" },
      signal: AbortSignal.timeout(PAGE_TIMEOUT),
    });
    if (!response.ok) throw new Error(`LTA ${response.status}`);
    const value = (await response.json())?.value;
    if (!Array.isArray(value)) throw new Error("LTA bad body");
    rows.push(...value);
    if (value.length < PAGE) return rows;
  }
  throw new Error("LTA too many pages");
}

function compact(rows) {
  const stops = {};
  for (const row of rows) {
    const code = row?.BusStopCode;
    const place = coordinate(row?.Latitude, row?.Longitude);
    if (!STOP_CODE.test(code ?? "") || typeof row.Description !== "string" || !row.Description.trim() || !place) continue;
    stops[code] = [row.Description.trim(), typeof row.RoadName === "string" ? row.RoadName.trim() : "", Math.round(place.lat * 1e5) / 1e5, Math.round(place.lng * 1e5) / 1e5];
  }
  return stops;
}

const byService = (a, b) => a.localeCompare(b, "en", { numeric: true });

function routesFrom(sequences) {
  const routes = new Map();
  for (const [service, directions] of Object.entries(sequences ?? {})) {
    routes.set(service, (Array.isArray(directions) ? directions : Object.values(directions ?? {})).map((codes) => (Array.isArray(codes) ? codes : Object.values(codes ?? {})).filter((code) => typeof code === "string")));
  }
  return routes;
}

function servicesByStop(routes) {
  const found = new Map();
  for (const [service, directions] of routes) {
    for (const codes of directions) {
      for (const code of codes) {
        if (!found.has(code)) found.set(code, new Set());
        found.get(code).add(service);
      }
    }
  }
  return found;
}

function assemble(rows, sequences) {
  const routes = routesFrom(sequences);
  const calls = servicesByStop(routes);
  const map = new Map();
  map.routes = routes;
  map.servicesKnown = Boolean(sequences);
  for (const [code, row] of Object.entries(rows)) {
    const [name, road, lat, lon] = row;
    map.set(code, { code, name, road, lat, lon, services: [...(calls.get(code) ?? [])].sort(byService), words: `${name} ${road}`.toLowerCase().match(WORDS) ?? [] });
  }
  return map;
}

function makeCatalogue({ store, sequences, fetchStops, now = () => Date.now(), log = console }) {
  let cache = null;
  let memo = null;
  let failedAt = -Infinity;
  let pending = null;

  async function rebuild() {
    const at = now();
    let stale = false;
    if (!(memo && at - memo.at < REFRESH)) {
      const stored = (await store().get()).val();
      let rows = stored?.stops && at - (stored.at ?? 0) < REFRESH ? stored.stops : null;
      if (!rows) {
        try {
          rows = compact(await fetchStops());
          if (Object.keys(rows).length < 1000) throw new Error("too few stops");
          try {
            await store().set({ at, stops: rows });
          } catch {
            log.warn?.("aiStops store failed");
          }
        } catch (error) {
          log.warn?.(`aiStops fetch failed ${/LTA \d+/.exec(String(error?.message))?.[0] ?? ""}`.trim());
          rows = stored?.stops ?? null;
          stale = true;
        }
      }
      if (!rows) {
        failedAt = at;
        return cache?.map ?? null;
      }
      memo = { at: stale ? at - REFRESH + STALE_RETRY : at, rows };
    }
    let lists = null;
    try {
      lists = (await sequences().get()).val();
    } catch {
      log.warn?.("aiStops serviceStops unreadable");
    }
    cache = { at: stale || !lists ? at - REFRESH + STALE_RETRY : at, map: assemble(memo.rows, lists) };
    return cache.map;
  }

  return async function load() {
    const at = now();
    if (cache && at - cache.at < REFRESH) return cache.map;
    if (at - failedAt < RETRY) return cache?.map ?? null;
    pending ??= rebuild().catch((error) => {
      failedAt = at;
      log.warn?.(`aiStops failed ${error?.code ?? error?.name ?? ""}`.trim());
      return cache?.map ?? null;
    }).finally(() => { pending = null; });
    return pending;
  };
}

function distance(lat, lon, stop) {
  const rad = Math.PI / 180;
  const a = Math.sin(((stop.lat - lat) * rad) / 2) ** 2 + Math.cos(lat * rad) * Math.cos(stop.lat * rad) * Math.sin(((stop.lon - lon) * rad) / 2) ** 2;
  return Math.round(2 * EARTH * Math.asin(Math.sqrt(a)));
}

function findStops(map, { query = null, near = null, limit = 5 }) {
  const tokens = typeof query === "string" ? query.toLowerCase().match(WORDS) ?? [] : [];
  const numeric = tokens.length === 1 && /^\d+$/.test(tokens[0]);
  const point = near ? coordinate(near.lat, near.lon) : null;
  const found = [];
  for (const stop of map.values()) {
    if (tokens.length) {
      const hit = (numeric && stop.code.startsWith(tokens[0])) || tokens.every((token) => stop.words.some((word) => word.startsWith(token)));
      if (!hit) continue;
    }
    found.push({ stop, away: point ? distance(point.lat, point.lng, stop) : null, rank: numeric && stop.code === tokens[0] ? 0 : 1 });
  }
  found.sort((a, b) => a.rank - b.rank || (a.away ?? 0) - (b.away ?? 0) || (a.stop.code < b.stop.code ? -1 : 1));
  return found.slice(0, limit).map(({ stop, away }) => ({ code: stop.code, name: stop.name, road: stop.road, services: stop.services, ...(away === null ? {} : { distance_m: away }) }));
}

function ends(map, end) {
  if (end.stop_code !== undefined) {
    const stop = map.get(end.stop_code);
    return stop ? [{ stop, walk: 0 }] : null;
  }
  const point = coordinate(end.lat, end.lon);
  const near = [];
  for (const stop of map.values()) {
    const away = distance(point.lat, point.lng, stop);
    if (away <= TRIP_RADIUS) near.push({ stop, walk: away });
  }
  return near.sort((a, b) => a.walk - b.walk || (a.stop.code < b.stop.code ? -1 : 1)).slice(0, TRIP_NEAREST);
}

function ride(codes, boards, alights) {
  let best = null;
  for (let i = 0; i < codes.length; i += 1) {
    const from = boards.get(codes[i]);
    if (!from) continue;
    const seen = new Set();
    for (let j = i + 1; j < codes.length; j += 1) {
      const to = alights.get(codes[j]);
      if (!to || codes[j] === codes[i] || seen.has(codes[j])) continue;
      seen.add(codes[j]);
      const candidate = { from, to, total: from.walk + to.walk, stops: j - i };
      if (!best || candidate.total < best.total || (candidate.total === best.total && candidate.stops < best.stops)) best = candidate;
    }
  }
  return best;
}

function planTrip(map, { from, to, limit = 5 }) {
  const start = ends(map, from);
  const finish = ends(map, to);
  if (!start || !finish) return { error: "unknown_stop" };
  const boards = new Map(start.map((entry) => [entry.stop.code, entry]));
  const alights = new Map(finish.map((entry) => [entry.stop.code, entry]));
  const options = [];
  for (const service of new Set(start.flatMap((entry) => entry.stop.services))) {
    let best = null;
    for (const codes of map.routes.get(service) ?? []) {
      const found = ride(codes, boards, alights);
      if (found && (!best || found.total < best.total || (found.total === best.total && found.stops < best.stops))) best = found;
    }
    if (best) options.push({ service, total: best.total, stops: best.stops, board: best.from, alight: best.to });
  }
  options.sort((a, b) => a.total - b.total || a.stops - b.stops || a.service.localeCompare(b.service, "en", { numeric: true }));
  const place = ({ stop, walk }) => ({ stop_code: stop.code, name: stop.name, road: stop.road, walk_m: walk });
  return { options: options.slice(0, limit).map((option) => ({ service: option.service, board: place(option.board), alight: place(option.alight), stops: option.stops })) };
}

module.exports = { makeCatalogue, planTrip, findStops, fetchBusStops, compact, assemble, REFRESH };
