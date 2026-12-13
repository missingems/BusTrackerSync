const { coordinate } = require("./geo");

const STOP_SETBACK = 5;
const MAX_OFFSET = 200;
const UPSTREAM_EDGE_OFFSET = 100;
const LOOP_TIE_SLACK = 60;
const NOMINAL_SPEED = 5.5;
const FASTEST_SPEED = 16;
const SLOWEST_SPEED = 2;
const EARLY_SLACK = 30;
const LATE_SLACK = 180;
const MAX_STOPS = 30;
const MAX_SERVICES = 25;
const MAX_SERVICE_STOPS = 16;
const SERVICE_KEY = /^[0-9A-Za-z]{1,5}$/;

function roundCoord(value) {
  return Math.round(value * 1e5) / 1e5;
}

function parseRouteStops(raw, maxStops = MAX_STOPS) {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const result = [];
  for (const entry of raw.slice(-maxStops)) {
    if (!Array.isArray(entry) || entry.length < 2) return null;
    const spot = coordinate(entry[0], entry[1]);
    if (!spot) return null;
    result.push([roundCoord(spot.lat), roundCoord(spot.lng)]);
  }
  return result.length >= 2 ? result : null;
}

function parseStopRoutes(raw, maxServices = MAX_SERVICES, maxStops = MAX_SERVICE_STOPS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = {};
  let count = 0;
  for (const [service, list] of Object.entries(raw)) {
    if (count >= maxServices) break;
    if (!SERVICE_KEY.test(service)) continue;
    const parsed = parseRouteStops(list, maxStops);
    if (!parsed) continue;
    result[service] = parsed;
    count += 1;
  }
  return count > 0 ? result : null;
}

function meters(a, b) {
  const scale = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180);
  const dx = (b.lng - a.lng) * scale * 111_320;
  const dy = (b.lat - a.lat) * 110_574;
  return Math.hypot(dx, dy);
}

function stopsAway(position, routeStops, { etaSeconds = null } = {}) {
  if (!position || !Array.isArray(routeStops) || routeStops.length < 2) return null;
  const stops = routeStops.map((entry) => (Array.isArray(entry) ? coordinate(entry[0], entry[1]) : null));
  if (stops.some((spot) => !spot)) return null;

  const along = [0];
  for (let i = 1; i < stops.length; i += 1) {
    along.push(along[i - 1] + meters(stops[i - 1], stops[i]));
  }
  const target = along[stops.length - 1];
  if (!(target > 0)) return null;

  const candidates = [];
  let minOffset = Infinity;
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i];
    const b = stops[i + 1];
    const scale = Math.cos((a.lat * Math.PI) / 180);
    const dx = (b.lng - a.lng) * scale * 111_320;
    const dy = (b.lat - a.lat) * 110_574;
    const px = (position.lng - a.lng) * scale * 111_320;
    const py = (position.lat - a.lat) * 110_574;
    const span = dx * dx + dy * dy;
    const t = span > 0 ? Math.min(Math.max((px * dx + py * dy) / span, 0), 1) : 0;
    const offset = Math.hypot(px - dx * t, py - dy * t);
    const dist = along[i] + t * Math.sqrt(span);
    if (offset < minOffset) minOffset = offset;
    candidates.push({ index: i, t, offset, dist });
  }
  if (!Number.isFinite(minOffset) || minOffset > MAX_OFFSET) return null;

  const close = candidates.filter((candidate) => candidate.offset <= minOffset + LOOP_TIE_SLACK);
  let best;
  if (close.length > 1 && Number.isFinite(etaSeconds) && etaSeconds >= 0) {
    best = close.reduce((chosen, candidate) => {
      const expected = Math.max(0, target - candidate.dist) / NOMINAL_SPEED;
      const chosenExpected = Math.max(0, target - chosen.dist) / NOMINAL_SPEED;
      const err = Math.abs(expected - etaSeconds);
      const chosenErr = Math.abs(chosenExpected - etaSeconds);
      if (Math.abs(err - chosenErr) > 30) return err < chosenErr ? candidate : chosen;
      return candidate.offset < chosen.offset ? candidate : chosen;
    });
  } else {
    best = close.reduce((chosen, candidate) => (candidate.offset < chosen.offset ? candidate : chosen));
  }

  if (best.index === 0 && best.t === 0 && best.offset > UPSTREAM_EDGE_OFFSET) return null;

  const goal = target - STOP_SETBACK;
  const remaining = Math.max(0, target - best.dist);
  if (Number.isFinite(etaSeconds) && etaSeconds >= 0) {
    if (etaSeconds + EARLY_SLACK < remaining / FASTEST_SPEED) return null;
    if (etaSeconds > remaining / SLOWEST_SPEED + LATE_SLACK) return null;
  }
  if (best.dist >= goal - 15) return 0;

  let ahead = 0;
  for (let i = 0; i < stops.length - 1; i += 1) {
    if (along[i] - STOP_SETBACK > best.dist + 1) ahead += 1;
  }
  return ahead + 1;
}

module.exports = { parseRouteStops, parseStopRoutes, stopsAway, MAX_STOPS, MAX_SERVICES, MAX_SERVICE_STOPS };
