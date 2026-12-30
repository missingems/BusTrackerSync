const crypto = require("node:crypto");
const STATIONS = require("./stations.json");
const { parseAlerts } = require("./serviceAlerts");

const SGT = 8 * 3600 * 1000;
const FORECAST_LINES = { NS: "NSL", EW: "EWL", CG: "CGL", NE: "NEL", CC: "CCL", CE: "CEL", DT: "DTL", TE: "TEL", BP: "BPL", STC: "SLRT", SE: "SLRT", SW: "SLRT", PTC: "PLRT", PE: "PLRT", PW: "PLRT" };
const STATION_CODE = /^([A-Z]{2,3})(\d{0,2})$/;
const LEVELS = { l: "low", m: "moderate", h: "high" };
const LEVEL_NAMES = Object.values(LEVELS);
const FREE_BUS = ["none", "some_stations", "island_wide"];
const MAX_SLOTS = 48;
const AFTER_MIDNIGHT = 240;
const PAST_SLOTS = 15 * 60_000;
const MAX_TRIP_NAME = 60;
const TRIP_LIFETIME = 3600;
const NAMES = (() => {
  const byName = new Map();
  for (const [code, name] of Object.entries(STATIONS)) {
    const key = name.toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(code);
  }
  return byName;
})();

const sgIso = (time) => new Date(time + SGT).toISOString().replace(/\.\d{3}Z$/, "+08:00");
const sgDay = (time) => new Date(time + SGT).toISOString().slice(0, 10);

function stationCodes(query) {
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  const code = trimmed.toUpperCase();
  if (STATION_CODE.test(code)) return Object.hasOwn(STATIONS, code) ? [code] : null;
  const found = NAMES.get(trimmed.toLowerCase());
  return found ? [...found].sort((a, b) => a.localeCompare(b, "en", { numeric: true })) : null;
}

function forecastLine(code) {
  const match = STATION_CODE.exec(code);
  return match ? FORECAST_LINES[match[1]] ?? null : null;
}

function crowdSlots(body, code, at) {
  let parsed;
  try {
    parsed = typeof body === "string" ? JSON.parse(body) : body;
  } catch {
    return null;
  }
  const slots = [];
  for (const entry of parsed?.value ?? []) {
    for (const station of entry?.Stations ?? []) {
      if (station?.Station !== code) continue;
      for (const slot of station?.Interval ?? []) {
        const start = Date.parse(slot?.Start ?? "");
        const level = LEVELS[String(slot?.CrowdLevel ?? "").trim().toLowerCase()];
        if (!Number.isFinite(start) || !level || sgDay(start) !== sgDay(at) || start < at - PAST_SLOTS) continue;
        slots.push({ start, level });
      }
    }
  }
  slots.sort((a, b) => a.start - b.start);
  return slots.slice(0, MAX_SLOTS).map(({ start, level }) => ({ start: sgIso(start), level }));
}

function trainStatus(body) {
  const parsed = parseAlerts(body);
  if (!parsed.ok) return null;
  const lines = Object.values(parsed.disruptions).map((disruption) => {
    const first = disruption.stations[0];
    const last = disruption.stations.at(-1);
    return {
      line: disruption.line,
      direction: disruption.direction || null,
      from: first ? STATIONS[first] ?? first : null,
      to: last ? STATIONS[last] ?? last : null,
      stations: disruption.stations.length,
      free_bus: disruption.islandWide ? FREE_BUS[2] : disruption.freeBus > 0 ? FREE_BUS[1] : FREE_BUS[0],
    };
  });
  return { status: lines.length ? "disrupted" : "normal", lines };
}

function routeFor(map, service) {
  const directions = map.routes.get(service);
  if (!directions) return null;
  return {
    service,
    directions: directions.filter((codes) => codes.length).map((codes, index) => ({
      direction: index + 1,
      stops: codes.map((code) => {
        const stop = map.get(code);
        return { stop_code: code, name: stop?.name ?? code, road: stop?.road ?? "" };
      }),
    })),
  };
}

const clock = (minutes) => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function window(first, last) {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < 0) return null;
  return { first: clock(first), last: clock(last), last_next_day: last < first || last < AFTER_MIDNIGHT };
}

function hoursFor(table, stop, service) {
  const row = table?.[stop];
  if (!row) return [];
  const names = service ? (Object.hasOwn(row, service) ? [service] : []) : Object.keys(row).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  return names.map((name) => {
    const [wf, wl, sf, sl, uf, ul] = row[name];
    return { service: name, weekday: window(wf, wl), saturday: window(sf, sl), sunday: window(uf, ul) };
  });
}

function spot(end) {
  return end.stop_code !== undefined ? end.stop_code : `${end.lat.toFixed(5)},${end.lon.toFixed(5)}`;
}

function tripPush({ link, from, to, fromName, toName, client = "", now }) {
  const key = crypto.createHash("sha256").update(link).digest("hex").slice(0, 16);
  const title = toName
    ? { "title-loc-key": "AITripTitle", "title-loc-args": [toName] }
    : { "title-loc-key": "AITripTitlePlain" };
  const trip = { to: spot(to), ...(from ? { from: spot(from) } : {}), ...(toName ? { toName } : {}), ...(fromName ? { fromName } : {}) };
  return {
    headers: { "apns-expiration": String(Math.floor(now / 1000) + TRIP_LIFETIME), "apns-collapse-id": `ai-trip-${key}` },
    payload: {
      aps: {
        alert: { ...title, "loc-key": "AITripBody", ...(client ? { "subtitle-loc-key": "AILeaveVia", "subtitle-loc-args": [client] } : {}) },
        sound: "default",
        "thread-id": `ai-trip-${key}`,
        "interruption-level": "active",
      },
      aiTrip: trip,
    },
  };
}

const stationName = (code) => STATIONS[code] ?? code;

module.exports = { LEVEL_NAMES, FREE_BUS, stationName, stationCodes, forecastLine, crowdSlots, trainStatus, routeFor, hoursFor, tripPush, sgIso, sgDay, MAX_TRIP_NAME };
