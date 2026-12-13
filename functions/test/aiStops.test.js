const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryRef } = require("./support/memory-ref");
const { rows, sequences } = require("./support/catalogue");
const { makeCatalogue, fetchBusStops, compact, assemble, findStops, REFRESH } = require("../src/aiStops");

const NOW = Date.parse("2026-12-12T09:00:00+08:00");
const lta = (code, name, lat = 1.3, lng = 103.8, road = "Some Rd") => ({ BusStopCode: code, Description: name, RoadName: road, Latitude: lat, Longitude: lng });
const many = Array.from({ length: 1200 }, (_, i) => lta(String(10000 + i), `Stop ${i}`));

function setup({ stored = null, lists = sequences, fetched = many } = {}) {
  const clock = { at: NOW };
  const data = { store: memoryRef(stored === null ? {} : { aiStops: stored }, { nullFirst: true }), lists: memoryRef({}, { nullFirst: true }) };
  const state = { fetches: 0, down: false, lists };
  const store = () => data.store.child("aiStops");
  const sequencesRef = () => ({ get: async () => ({ val: () => state.lists }) });
  const warnings = [];
  const load = makeCatalogue({
    store,
    sequences: sequencesRef,
    fetchStops: async () => {
      state.fetches += 1;
      if (state.down) throw new Error("LTA 503");
      return fetched;
    },
    now: () => clock.at,
    log: { warn: (line) => warnings.push(line) },
  });
  return { clock, data, state, load, warnings, store };
}

test("the catalogue fetches LTA once, saves it compactly, and joins the services per stop", async () => {
  const context = setup();
  const map = await context.load();
  assert.equal(map.size, 1200);
  assert.equal(context.state.fetches, 1);
  const saved = (await context.store().get()).val();
  assert.equal(saved.at, NOW);
  assert.deepEqual(saved.stops["10000"], ["Stop 0", "Some Rd", 1.3, 103.8]);
  assert.deepEqual(await context.load(), map);
  assert.equal(context.state.fetches, 1);
});

test("a fresh stored copy is used without calling LTA, and the services come from serviceStops", async () => {
  const context = setup({ stored: { at: NOW - 3_600_000, stops: rows } });
  const map = await context.load();
  assert.equal(context.state.fetches, 0);
  assert.deepEqual(map.get("09037").services, ["14", "99", "174"]);
  assert.deepEqual(map.get("83139").services, ["8"]);
  assert.equal(map.get("09037").name, "Orchard Stn");
  assert.equal(map.get("11111"), undefined);
});

test("it refreshes after 24 hours, and concurrent loads share one fetch", async () => {
  const context = setup();
  await Promise.all([context.load(), context.load(), context.load()]);
  assert.equal(context.state.fetches, 1);
  context.clock.at += REFRESH - 1;
  await context.load();
  assert.equal(context.state.fetches, 1);
  context.clock.at += 2;
  await context.load();
  assert.equal(context.state.fetches, 2);
});

test("when LTA fails the stale stored copy is used and retried in 10 minutes", async () => {
  const context = setup({ stored: { at: NOW - 2 * REFRESH, stops: rows } });
  context.state.down = true;
  const map = await context.load();
  assert.equal(map.size, 5);
  assert.equal(context.state.fetches, 1);
  assert.deepEqual(context.warnings, ["aiStops fetch failed LTA 503"]);
  context.clock.at += 5 * 60_000;
  await context.load();
  assert.equal(context.state.fetches, 1);
  context.state.down = false;
  context.clock.at += 6 * 60_000;
  assert.equal((await context.load()).size, 1200);
  assert.equal(context.state.fetches, 2);
});

test("with nothing stored and LTA down it is unavailable, and tries again after a minute", async () => {
  const context = setup();
  context.state.down = true;
  assert.equal(await context.load(), null);
  assert.equal(await context.load(), null);
  assert.equal(context.state.fetches, 1);
  context.clock.at += 61_000;
  context.state.down = false;
  assert.equal((await context.load()).size, 1200);
});

test("a short or missing serviceStops makes it unavailable instead of guessing services", async () => {
  const none = setup({ stored: { at: NOW, stops: rows }, lists: null });
  assert.equal(await none.load(), null);
  const tiny = setup({ fetched: many.slice(0, 10) });
  assert.equal(await tiny.load(), null);
  assert.equal((await tiny.store().get()).val(), null);
});

test("compact keeps real stops only, with five decimals", () => {
  const out = compact([lta("01012", " Hotel ", 1.296848254, 103.852535917, " Victoria St "), lta("1", "Bad code"), lta("01013", "", 1.3, 103.8), lta("01014", "Far", 40, 103.8), { BusStopCode: "01015" }, lta("01016", "No road", 1.3, 103.8, null)]);
  assert.deepEqual(out, { "01012": ["Hotel", "Victoria St", 1.29685, 103.85254], "01016": ["No road", "", 1.3, 103.8] });
});

test("fetchBusStops pages 500 at a time with the key and stops at a short page", async () => {
  const calls = [];
  const pages = [Array(500).fill(lta("01012", "A")), Array(500).fill(lta("01012", "A")), Array(7).fill(lta("01012", "A"))];
  const rowsOut = await fetchBusStops("KEY", async (url, options) => {
    calls.push({ url, key: options.headers.AccountKey, timed: options.signal instanceof AbortSignal });
    return { ok: true, status: 200, json: async () => ({ value: pages[calls.length - 1] }) };
  });
  assert.equal(rowsOut.length, 1007);
  assert.deepEqual(calls.map((call) => call.url.split("?")[1]), ["$skip=0", "$skip=500", "$skip=1000"]);
  assert.ok(calls.every((call) => call.key === "KEY" && call.timed));
  await assert.rejects(fetchBusStops("KEY", async () => ({ ok: false, status: 503 })), /LTA 503/);
  await assert.rejects(fetchBusStops("KEY", async () => ({ ok: true, json: async () => ({}) })), /bad body/);
});

test("findStops ranks an exact code first and sorts by distance with a point", () => {
  const map = assemble(rows, sequences);
  assert.deepEqual(findStops(map, { query: "01012", limit: 5 }).map((stop) => stop.code), ["01012"]);
  assert.deepEqual(findStops(map, { query: "0101", limit: 5 }).map((stop) => stop.code), ["01012", "01013"]);
  assert.deepEqual(findStops(map, { query: "st. joseph" , limit: 5 }).map((stop) => stop.code), ["01013"]);
  const near = findStops(map, { near: { lat: 1.2977, lon: 103.8532 }, limit: 2 });
  assert.deepEqual(near.map((stop) => stop.code), ["01013", "01012"]);
  assert.equal(typeof near[0].distance_m, "number");
  assert.equal(findStops(map, { query: "victoria" , limit: 5 })[0].distance_m, undefined);
});
