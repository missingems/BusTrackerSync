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

test("a missing serviceStops leaves stops known but services unknown instead of guessing, and a short stop list is unavailable", async () => {
  const none = setup({ stored: { at: NOW, stops: rows }, lists: null });
  const bare = await none.load();
  assert.equal(bare.servicesKnown, false);
  assert.deepEqual(bare.get("01012").services, []);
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

const { planTrip } = require("../src/aiStops");

const spot = (name, lat, lon = 103.8) => [name, "Test Rd", lat, lon];
const network = () => assemble(
  {
    10001: spot("Alpha", 1.3),
    10002: spot("Bravo", 1.301),
    10003: spot("Charlie", 1.31),
    10004: spot("Delta", 1.32),
    10005: spot("Echo", 1.3205),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(20001 + i), spot(`Near ${i + 1}`, 1.4 + i * 0.0001)])),
    30001: spot("Far", 1.41),
  },
  {
    1: [["10001", "10002", "10003", "10004"], ["10004", "10003", "10002", "10001"]],
    T: [["10001", "10004"]],
    S: [["10001", "10002", "10003", "10005"]],
    Z: [["10002", "10005"]],
    X: [["10002", "10001"]],
    Y: [["10001", "10003"], ["10004", "10002"]],
    L: [["10001", "10003", "10004", "10001", "10003"]],
    Q: [["20010", "30001"]],
    R: [["20003", "30001"]],
  },
);
const names = (result) => result.options.map((option) => `${option.service}:${option.board.stop_code}>${option.alight.stop_code}:${option.stops}`);

test("planTrip rides forward in one direction, best total walk first, then fewest stops, one option per service", () => {
  const map = network();
  const out = planTrip(map, { from: { lat: 1.3, lon: 103.8 }, to: { lat: 1.32, lon: 103.8 }, limit: 10 });
  assert.deepEqual(names(out), ["T:10001>10004:1", "L:10001>10004:2", "1:10001>10004:3", "S:10001>10005:3", "Z:10002>10005:1"]);
  assert.deepEqual(out.options[0], { service: "T", board: { stop_code: "10001", name: "Alpha", road: "Test Rd", walk_m: 0 }, alight: { stop_code: "10004", name: "Delta", road: "Test Rd", walk_m: 0 }, stops: 1 });
  assert.ok(out.options[4].board.walk_m > 100 && out.options[4].alight.walk_m > 50);
  assert.equal(planTrip(map, { from: { lat: 1.3, lon: 103.8 }, to: { lat: 1.32, lon: 103.8 }, limit: 2 }).options.length, 2);
});

test("planTrip never goes backwards or across directions", () => {
  const map = network();
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10001" }, to: { stop_code: "10002" } })), ["1:10001>10002:1", "S:10001>10002:1"]);
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10002" }, to: { stop_code: "10001" } })), ["1:10002>10001:1", "X:10002>10001:1"]);
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10001" }, to: { stop_code: "10002" } })).filter((entry) => entry.startsWith("X")), []);
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10001" }, to: { stop_code: "10003" } })).filter((entry) => entry.startsWith("Y")), ["Y:10001>10003:1"]);
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10001" }, to: { stop_code: "10002" } })).filter((entry) => entry.startsWith("Y") || entry.startsWith("X")), []);
  assert.deepEqual(names(planTrip(map, { from: { stop_code: "10003" }, to: { stop_code: "10001" } })).filter((entry) => entry.startsWith("T")), []);
});

test("planTrip handles a loop that visits a stop twice with the nearest later visit", () => {
  const map = network();
  const loops = (from, to) => planTrip(map, { from: { stop_code: from }, to: { stop_code: to } }).options.filter((option) => option.service === "L").map((option) => `${option.board.stop_code}>${option.alight.stop_code}:${option.stops}`);
  assert.deepEqual(loops("10001", "10003"), ["10001>10003:1"]);
  assert.deepEqual(loops("10003", "10001"), ["10003>10001:2"]);
  assert.deepEqual(loops("10004", "10003"), ["10004>10003:2"]);
  assert.deepEqual(loops("10003", "10004"), ["10003>10004:1"]);
  assert.deepEqual(loops("10001", "10001"), []);
});

test("planTrip accepts a stop code at either end, and a stop code with a point", () => {
  const map = network();
  const out = planTrip(map, { from: { stop_code: "10001" }, to: { lat: 1.32, lon: 103.8 } });
  assert.deepEqual(names(out), ["T:10001>10004:1", "L:10001>10004:2", "1:10001>10004:3", "S:10001>10005:3"]);
  assert.equal(out.options[0].board.walk_m, 0);
  assert.deepEqual(planTrip(map, { from: { stop_code: "99999" }, to: { stop_code: "10001" } }), { error: "unknown_stop" });
  assert.deepEqual(planTrip(map, { from: { stop_code: "10001" }, to: { stop_code: "99999" } }), { error: "unknown_stop" });
});

test("planTrip is empty when an end is further than 500 m from every stop", () => {
  const map = network();
  assert.deepEqual(planTrip(map, { from: { lat: 1.36, lon: 103.8 }, to: { lat: 1.32, lon: 103.8 } }), { options: [] });
  assert.deepEqual(planTrip(map, { from: { lat: 1.3, lon: 103.8 }, to: { lat: 1.36, lon: 103.8 } }), { options: [] });
  assert.deepEqual(planTrip(map, { from: { lat: 1.36, lon: 103.8 }, to: { lat: 1.37, lon: 103.8 } }), { options: [] });
});

test("planTrip looks only at the 8 nearest stops to a point", () => {
  const map = network();
  const found = (service) => names(planTrip(map, { from: { lat: 1.4, lon: 103.8 }, to: { lat: 1.41, lon: 103.8 } })).some((entry) => entry.startsWith(`${service}:`));
  assert.equal(found("R"), true);
  assert.equal(found("Q"), false);
});
