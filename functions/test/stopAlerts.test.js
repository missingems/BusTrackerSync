const test = require("node:test");
const assert = require("node:assert/strict");
const { parseRouteStops, parseStopRoutes, stopsAway } = require("../src/stopsAway");
const { alertFields, stopAlertFields } = require("../src/alertFields");
const { arrivalAlert, stopArrivalAlert } = require("../src/state");
const { arrivalPayload, stopArrivalPayload, stopArrivalHeaders } = require("../src/apns");
const { pollRound } = require("../src/poller");
const { memoryRef } = require("./support/memory-ref");

const now = Date.parse("2026-12-13T08:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");
const TOKEN = "ab".repeat(32);
const ALERT_TOKEN = "cd".repeat(32);

const straightRoute = [
  [1.3000, 103.8400],
  [1.3000, 103.8436],
  [1.3000, 103.8472],
  [1.3000, 103.8508],
];

function makeBus(ms, extra = {}) {
  return {
    EstimatedArrival: iso(ms),
    Latitude: "1.3000",
    Longitude: "103.8454",
    Load: "SEA",
    Type: "DD",
    VisitNumber: "1",
    DestinationCode: "01012",
    ...extra,
  };
}

test("stopsAway counts intermediate stops plus target along route", () => {
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8490 }, straightRoute), 1);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8454 }, straightRoute), 2);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8418 }, straightRoute), 3);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.85075 }, straightRoute), 0);
  assert.equal(stopsAway({ lat: 1.3100, lng: 103.8454 }, straightRoute), null);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8350 }, straightRoute), null);
  assert.equal(stopsAway(null, straightRoute), null);
});

test("stopsAway breaks opposite-side loop ties using ETA", () => {
  const loopRoute = [
    [1.3000, 103.8508],
    [1.3000, 103.8472],
    [1.3000, 103.8436],
    [1.3002, 103.8436],
    [1.3002, 103.8472],
    [1.3002, 103.8508],
  ];
  assert.equal(stopsAway({ lat: 1.3001, lng: 103.8490 }, loopRoute, { etaSeconds: 45 }), 1);
  assert.equal(stopsAway({ lat: 1.3001, lng: 103.8490 }, loopRoute, { etaSeconds: 300 }), 5);
});

test("alertFields and stopAlertFields sanitize routes and stop windows", () => {
  const busFields = alertFields({
    alertToken: ALERT_TOKEN,
    stopName: "Blk 147",
    alertLeads: [3, 5],
    alertStops: true,
    routeStops: [[1.3000012, 103.8400012], [1.3000012, 103.8508012]],
  });
  assert.equal(busFields.alertStops, true);
  assert.deepEqual(busFields.routeStops, [[1.3, 103.84], [1.3, 103.8508]]);

  const stopFields = stopAlertFields({
    alertToken: ALERT_TOKEN,
    stopName: "  Blk 147  ",
    alertWindow: 3,
    routeStopsByService: {
      "13": straightRoute,
      "BAD!": straightRoute,
      "99": [[0, 0], [1.3, 103.85]],
    },
  });
  assert.equal(stopFields.alertToken, ALERT_TOKEN);
  assert.equal(stopFields.stopName, "Blk 147");
  assert.equal(stopFields.alertWindow, 3);
  assert.deepEqual(Object.keys(stopFields.routeStopsByService), ["13"]);
  assert.equal(parseRouteStops([[1.3, 103.85]]), null);
  assert.equal(parseStopRoutes({}), null);
});

test("bus arrival alert computes stopsAway and formats localized keys when alertStops is enabled", () => {
  const reg = {
    token: TOKEN,
    service: "52",
    stopCode: "53379",
    stopName: "Blk 245",
    environment: "sandbox",
    tracked: now + 180_000,
    since: now - 300_000,
    createdAt: now - 300_000,
    alertToken: ALERT_TOKEN,
    alertLeads: [3],
    alertNext: true,
    alertStops: true,
    routeStops: straightRoute,
  };
  const service = {
    ServiceNo: "52",
    Operator: "SBST",
    NextBus: makeBus(now + 180_000, { Latitude: "1.3000", Longitude: "103.8454" }),
    NextBus2: makeBus(now + 840_000, { Latitude: "1.3000", Longitude: "103.8418" }),
  };
  const { fire } = arrivalAlert(reg, service, now);
  assert.equal(fire.stopsAway, 2);

  const payload = arrivalPayload({ registration: reg, id: "act-12345678", fire, operator: "SBST", now });
  assert.equal(payload.arrival.stopsAway, 2);
  assert.equal(payload.aps.alert["loc-key"], "ArrivalAlertBodyStopsNext1");
  assert.deepEqual(payload.aps.alert["loc-args"], ["2", "Blk 245", "14"]);

  const legacyPayload = arrivalPayload({ registration: { ...reg, alertStops: null }, id: "act-12345678", fire, operator: "SBST", now });
  assert.equal(legacyPayload.arrival.stopsAway, 2);
  assert.equal(legacyPayload.aps.alert["loc-key"], "ArrivalAlertBodyNext1");
});

test("stopArrivalAlert groups incoming buses within window, includes stopsAway, and suppresses repeats", () => {
  const reg = {
    kind: "stop",
    token: TOKEN,
    stopCode: "52051",
    stopName: "Blk 147",
    environment: "sandbox",
    expires: now + 1_200_000,
    createdAt: now - 60_000,
    alertToken: ALERT_TOKEN,
    alertWindow: 3,
    routeStopsByService: {
      "13": straightRoute,
      "133": straightRoute,
      "145": straightRoute,
      "52": straightRoute,
    },
  };
  const services = [
    { ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 75_000, { Latitude: "1.3000", Longitude: "103.8490" }) },
    { ServiceNo: "133", Operator: "SBST", NextBus: makeBus(now + 135_000, { Latitude: "1.3000", Longitude: "103.8454" }) },
    { ServiceNo: "145", Operator: "SBST", NextBus: makeBus(now + 195_000, { Latitude: "1.3000", Longitude: "103.8418" }) },
    { ServiceNo: "52", Operator: "SBST", NextBus: makeBus(now + 360_000, { Latitude: "1.3000", Longitude: "103.8418" }) },
  ];

  const first = stopArrivalAlert(reg, services, now);
  assert.ok(first.fire);
  assert.deepEqual(first.fire.buses.map((b) => [b.service, b.stopsAway]), [["13", 1], ["133", 2], ["145", 3]]);

  const payload = stopArrivalPayload({ registration: reg, id: "stop-12345678", fire: first.fire, now });
  assert.equal(payload.aps.category, "STOP_ARRIVING");
  assert.equal(payload.aps.alert.title, "Blk 147");
  assert.equal(payload.aps.alert.body, "Bus 13 arrives in 1 min. Then 133 in 2 min and 145 in 3 min.");
  assert.equal(payload.arrival.kind, "stop");
  assert.equal(payload.arrival.buses.length, 3);
  assert.equal(payload.arrival.buses[1].stopsAway, 2);

  const headers = stopArrivalHeaders({ id: "stop-12345678", now });
  assert.match(headers["apns-collapse-id"], /^stop-arr-/);
  assert.equal("interruption-level" in payload.aps, false);

  const afterFirst = { ...reg, stopAlerts: first.stopAlerts };
  const repeat = stopArrivalAlert(afterFirst, services, now + 20_000);
  assert.equal(repeat.fire, null);

  const flickeredOut = services.filter((s) => s.ServiceNo !== "145");
  const flicker1 = stopArrivalAlert({ ...reg, stopAlerts: repeat.stopAlerts }, flickeredOut, now + 40_000);
  assert.equal(flicker1.fire, null);
  const flicker2 = stopArrivalAlert({ ...reg, stopAlerts: flicker1.stopAlerts }, services, now + 60_000);
  assert.equal(flicker2.fire, null);

  const fourthEnters = services.map((s) => (s.ServiceNo === "52"
    ? { ...s, NextBus: makeBus(now + 240_000, { Latitude: "1.3000", Longitude: "103.8454" }) }
    : s));
  const held = stopArrivalAlert({ ...reg, stopAlerts: flicker2.stopAlerts }, fourthEnters, now + 80_000);
  assert.equal(held.fire, null);
  const second = stopArrivalAlert({ ...reg, stopAlerts: held.stopAlerts }, fourthEnters, now + 130_000);
  assert.ok(second.fire);
  assert.deepEqual(second.fire.buses.map((b) => b.service), ["133", "145", "52"]);
});

test("stop alerts stay at least two minutes apart and a held bus fires once the gap passes", () => {
  const reg = { kind: "stop", stopCode: "52051", stopName: "Blk 147", alertToken: ALERT_TOKEN, alertWindow: 5 };
  const one = [{ ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 75_000) }];
  const first = stopArrivalAlert(reg, one, now);
  assert.ok(first.fire);
  assert.equal(first.stopAlerts.at, now);
  const two = [...one, { ServiceNo: "52", Operator: "SBST", NextBus: makeBus(now + 120_000) }];
  const early = stopArrivalAlert({ ...reg, stopAlerts: first.stopAlerts }, two, now + 5_000);
  assert.equal(early.fire, null);
  assert.equal(early.stopAlerts.at, now);
  const still = stopArrivalAlert({ ...reg, stopAlerts: early.stopAlerts }, two, now + 60_000);
  assert.equal(still.fire, null);
  const later = stopArrivalAlert({ ...reg, stopAlerts: still.stopAlerts }, two, now + 125_000);
  assert.ok(later.fire);
  assert.deepEqual(later.fire.buses.map((b) => b.service), ["52"]);
  assert.equal(later.fire.n, 2);
});

test("stopArrivalPayload names a single bus without stop counts", () => {
  const payload = stopArrivalPayload({
    registration: { stopCode: "52051", stopName: "Blk 147" },
    id: "stop-12345678",
    fire: {
      n: 1,
      window: 3,
      buses: [{ service: "13", operator: "SBST", bus: makeBus(now + 135_000), time: now + 135_000, stopsAway: 2 }],
    },
    now,
  });
  assert.equal(payload.aps.alert.title, "Blk 147");
  assert.equal(payload.aps.alert.body, "Bus 13 arrives in 2 min.");
});

test("pollRound sends stop alert push alongside stop Live Activity and respects gone Live Activity", async () => {
  const ref = memoryRef({
    "stop-12345678": {
      kind: "stop",
      token: TOKEN,
      stopCode: "52051",
      stopName: "Blk 147",
      environment: "sandbox",
      expires: now + 1_200_000,
      createdAt: now - 60_000,
      alertToken: ALERT_TOKEN,
      alertWindow: 3,
      routeStopsByService: { "13": straightRoute, "133": straightRoute },
    },
  });
  const sent = [];
  const apns = {
    send: async (push) => {
      sent.push(push);
      return { status: 200, reason: null };
    },
  };
  const services = [
    { ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 90_000, { Latitude: "1.3000", Longitude: "103.8490" }) },
    { ServiceNo: "133", Operator: "SBST", NextBus: makeBus(now + 150_000, { Latitude: "1.3000", Longitude: "103.8454" }) },
  ];

  const stats1 = await pollRound({ ref, accountKey: "k", apns, fetcher: async () => services, now: () => now, log: {} });
  assert.equal(stats1.updates, 1);
  assert.equal(stats1.alerts, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].pushType, "alert");
  assert.equal(sent[1].payload.aps.category, "STOP_ARRIVING");
  assert.equal(sent[1].payload.arrival.buses.length, 2);

  sent.length = 0;
  const stats2 = await pollRound({ ref, accountKey: "k", apns, fetcher: async () => services, now: () => now + 20_000, log: {} });
  assert.equal(stats2.alerts, 0);
  assert.equal(sent.filter((p) => p.pushType === "alert").length, 0);
});

test("stopArrivalAlert fires again when a departed bus is replaced by the next bus of that service", () => {
  const reg = {
    kind: "stop",
    token: TOKEN,
    stopCode: "52051",
    stopName: "Blk 147",
    environment: "sandbox",
    expires: now + 1_200_000,
    createdAt: now - 60_000,
    alertToken: ALERT_TOKEN,
    alertWindow: 3,
    routeStopsByService: { "13": straightRoute },
  };
  const firstBus = [{ ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 60_000, { Latitude: "1.3000", Longitude: "103.8490" }) }];
  const r1 = stopArrivalAlert(reg, firstBus, now);
  assert.ok(r1.fire);
  assert.equal(r1.fire.n, 1);

  const later = now + 120_000;
  const nextBus = [{ ServiceNo: "13", Operator: "SBST", NextBus: makeBus(later + 150_000, { Latitude: "1.3000", Longitude: "103.8454" }) }];
  const r2 = stopArrivalAlert({ ...reg, stopAlerts: r1.stopAlerts }, nextBus, later);
  assert.ok(r2.fire);
  assert.equal(r2.fire.n, 2);
  assert.equal(r2.fire.buses[0].stopsAway, 2);
});

test("pollRound skips stop alert when the stop Live Activity token is gone", async () => {
  const ref = memoryRef({
    "stop-gone1234": {
      kind: "stop",
      token: TOKEN,
      stopCode: "52051",
      stopName: "Blk 147",
      environment: "sandbox",
      expires: now + 1_200_000,
      createdAt: now - 60_000,
      alertToken: ALERT_TOKEN,
      alertWindow: 3,
    },
  });
  const sent = [];
  const apns = {
    send: async (push) => {
      sent.push(push);
      return push.pushType === "alert" ? { status: 200, reason: null } : { status: 410, reason: "Unregistered" };
    },
  };
  const services = [{ ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 90_000) }];
  const stats = await pollRound({ ref, accountKey: "k", apns, fetcher: async () => services, now: () => now, log: {} });
  assert.equal(stats.removed, 1);
  assert.equal(stats.alerts, 0);
  assert.equal(sent.filter((p) => p.pushType === "alert").length, 0);
});

const stopReg = (extra = {}) => ({
  kind: "stop",
  token: TOKEN,
  stopCode: "52051",
  stopName: "Blk 147",
  environment: "sandbox",
  expires: now + 3_600_000,
  createdAt: now - 60_000,
  alertToken: ALERT_TOKEN,
  alertWindow: 4,
  routeStopsByService: { "13": straightRoute },
  ...extra,
});
const svc = (no, time, followingTime = null) => ({
  ServiceNo: no,
  Operator: "SBST",
  NextBus: makeBus(time),
  ...(followingTime != null ? { NextBus2: makeBus(followingTime) } : {}),
});
function runStopPolls(reg, steps) {
  let state = reg;
  return steps.map(([offset, services]) => {
    const result = stopArrivalAlert(state, services, now + offset);
    state = { ...state, stopAlerts: result.stopAlerts };
    return result;
  });
}

test("stopArrivalPayload body is one or two plain sentences from polled times only", () => {
  const registration = { stopCode: "09047", stopName: "Orchard Stn/Tang Plaza" };
  const entry = (service, ms, extra = {}) => ({ service, operator: "SBST", bus: makeBus(now + ms), time: now + ms, ...extra });
  const body = (buses, at = now) => stopArrivalPayload({ registration, id: "stop-12345678", fire: { n: 1, window: 15, buses }, now: at }).aps.alert.body;

  assert.equal(body([entry("190", -10_000)]), "Bus 190 is arriving now.");
  assert.equal(body([entry("190", 180_000)]), "Bus 190 arrives in 3 min.");
  assert.equal(body([entry("190", 20_000)]), "Bus 190 is arriving now.");

  assert.equal(
    body([entry("190", -10_000), entry("174", 60_000), entry("36", 120_000), entry("77", 180_000)]),
    "Bus 190 is arriving now. Then 174 in 1 min, 36 in 2 min and 77 in 3 min.",
  );
  assert.equal(
    body([entry("190", 120_000), entry("174", 240_000), entry("36", 360_000)]),
    "Bus 190 arrives in 2 min. Then 174 in 4 min and 36 in 6 min.",
  );
  assert.equal(body([entry("190", 120_000), entry("174", 240_000)]), "Bus 190 arrives in 2 min. Then 174 in 4 min.");
  assert.equal(
    body([entry("36", 120_000), entry("190", -10_000), entry("174", 60_000)]),
    "Bus 190 is arriving now. Then 174 in 1 min and 36 in 2 min.",
  );
  assert.equal(
    body([entry("190", -10_000), entry("174", 60_000), entry("36", 120_000), entry("77", 180_000), entry("12", 240_000), entry("7", 300_000)]),
    "Bus 190 is arriving now. Then 174 in 1 min, 36 in 2 min, 77 in 3 min and 2 more.",
  );
  assert.equal(
    body([entry("190", 60_000), entry("174", 120_000), entry("36", 180_000), entry("77", 240_000), entry("12", 300_000)]),
    "Bus 190 arrives in 1 min. Then 174 in 2 min, 36 in 3 min, 77 in 4 min and 1 more.",
  );
  assert.equal(
    body([entry("190", -10_000), entry("174", 60_000), entry("36", 120_000), entry("77", 180_000), entry("12", 240_000)]),
    "Bus 190 is arriving now. Then 174 in 1 min, 36 in 2 min, 77 in 3 min and 1 more.",
  );

  assert.equal(body([entry("190", -10_000), entry("174", -5_000)]), "Buses 190 and 174 are arriving now.");
  assert.equal(body([entry("190", -10_000), entry("174", -5_000), entry("36", 0)]), "Buses 190, 174 and 36 are arriving now.");
  assert.equal(body([entry("190", -10_000), entry("174", -5_000), entry("36", 60_000)]), "Buses 190 and 174 are arriving now. Then 36 in 1 min.");

  assert.equal(
    body([entry("190", -10_000), entry("174", -5_000), entry("36", -1_000), entry("77", 0), entry("12", 60_000)]),
    "Buses 190, 174, 36 and 77 are arriving now. Then 1 more.",
  );

  const text = body([entry("10e", 60_000, { stopsAway: 3 }), entry("174e", 120_000, { stopsAway: 2 })]);
  assert.equal(text, "Bus 10e arrives in 1 min. Then 174e in 2 min.");
  assert.equal(text.includes("15"), false);
  assert.equal(/stop|:|\n/.test(text), false);
});

test("stopArrivalPayload reads a bus under 60 s as arriving now, like the app's Arr, and floors later minutes", () => {
  const registration = { stopCode: "09047", stopName: "Orchard Stn/Tang Plaza" };
  const entry = (service, ms) => ({ service, operator: "SBST", bus: makeBus(now + ms), time: now + ms });
  const body = (buses) => stopArrivalPayload({ registration, id: "stop-12345678", fire: { n: 1, window: 15, buses }, now }).aps.alert.body;

  assert.equal(body([entry("190", 1_000)]), "Bus 190 is arriving now.");
  assert.equal(body([entry("190", 59_000)]), "Bus 190 is arriving now.");
  assert.equal(body([entry("190", 59_999)]), "Bus 190 is arriving now.");
  assert.equal(body([entry("190", 60_000)]), "Bus 190 arrives in 1 min.");
  assert.equal(body([entry("190", 119_000)]), "Bus 190 arrives in 1 min.");
  assert.equal(body([entry("190", 120_000)]), "Bus 190 arrives in 2 min.");
  assert.equal(
    body([entry("190", 59_000), entry("174", 60_000), entry("36", 119_000), entry("77", 120_000)]),
    "Bus 190 is arriving now. Then 174 in 1 min, 36 in 1 min and 77 in 2 min.",
  );
  assert.equal(body([entry("190", 59_000), entry("174", 30_000)]), "Buses 174 and 190 are arriving now.");
});

test("stopArrivalPayload keeps reported bus coordinates at 5 dp and leaves unreported buses without any", () => {
  const registration = { stopCode: "09047", stopName: "Orchard Stn/Tang Plaza" };
  const buses = [
    { service: "190", operator: "SBST", bus: makeBus(now + 60_000, { Latitude: "1.3040123456", Longitude: "103.8318987654" }), time: now + 60_000 },
    { service: "174", operator: "SBST", bus: makeBus(now + 120_000, { Latitude: "0", Longitude: "0" }), time: now + 120_000 },
  ];
  const payload = stopArrivalPayload({ registration, id: "stop-12345678", fire: { n: 1, window: 15, buses }, now });
  assert.deepEqual([payload.arrival.buses[0].lat, payload.arrival.buses[0].lng], [1.30401, 103.8319]);
  assert.equal("lat" in payload.arrival.buses[1], false);
  assert.equal("lng" in payload.arrival.buses[1], false);
  assert.equal(payload.aps.category, "STOP_ARRIVING");
  assert.equal(payload.arrival.kind, "stop");
});

test("stopArrivalPayload worst case stays far under the APNs 4 KB limit", () => {
  const registration = { stopCode: "09047", stopName: "Orchard Stn/Tang Plaza, Opp Very Long Building Name Plaza Tower" };
  const buses = ["190", "174e", "963R", "NR7", "CT18", "10e"].map((service, index) => ({
    service,
    operator: "SBST",
    stopsAway: 12 + index,
    bus: makeBus(now + (index + 1) * 60_000, { Latitude: "1.30401234", Longitude: "103.83189876" }),
    time: now + (index + 1) * 60_000,
  }));
  const payload = stopArrivalPayload({ registration, id: "stop-0123456789abcdef", fire: { n: 5, window: 15, buses }, now });
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 2000);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 4096);
});

test("stopArrivalAlert does not re-alert a bus whose ETA jumps later", () => {
  const withFollower = runStopPolls(stopReg(), [
    [0, [svc("13", now + 40_000, now + 600_000)]],
    [20_000, [svc("13", now + 200_000, now + 600_000)]],
  ]);
  assert.ok(withFollower[0].fire);
  assert.equal(withFollower[1].fire, null);

  const alone = runStopPolls(stopReg(), [
    [0, [svc("13", now + 40_000)]],
    [20_000, [svc("13", now + 200_000)]],
  ]);
  assert.ok(alone[0].fire);
  assert.equal(alone[1].fire, null);
});

test("stopArrivalAlert does not re-alert the same bus after a gap in successful polls", () => {
  const results = runStopPolls(stopReg(), [
    [0, [svc("13", now + 40_000, now + 700_000)]],
    [100_000, [svc("13", now + 130_000, now + 700_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.equal(results[1].fire, null);

  const slipped = runStopPolls(stopReg(), [
    [0, [svc("13", now + 40_000)]],
    [100_000, [svc("13", now + 125_000)]],
  ]);
  assert.equal(slipped[1].fire, null);
});

test("stopArrivalAlert does not re-alert after a window-edge flicker longer than two minutes", () => {
  const results = runStopPolls(stopReg(), [
    [0, [svc("13", now + 280_000)]],
    [60_000, [svc("13", now + 400_000)]],
    [130_000, [svc("13", now + 430_000)]],
    [200_000, [svc("13", now + 450_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.equal(results[1].fire, null);
  assert.equal(results[2].fire, null);
  assert.equal(results[3].fire, null);
});

test("stopArrivalAlert does not re-alert a service pushed out of the top five for a while", () => {
  const crowd = ["A1", "A2", "A3", "A4", "A5"].map((no, i) => svc(no, now + 680_000 + i * 1_000));
  const reg = stopReg({ alertWindow: 15, routeStopsByService: null });
  const results = runStopPolls(reg, [
    [0, [svc("13", now + 700_000)]],
    [130_000, [svc("13", now + 700_000), ...crowd]],
    [330_000, [svc("13", now + 700_000), ...crowd]],
    [430_000, [svc("13", now + 700_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.ok(results[1].fire);
  assert.deepEqual(results[1].fire.buses.map((bus) => bus.service), ["A1", "A2", "A3", "A4", "A5"]);
  assert.equal(results[2].fire, null);
  assert.equal(results[3].fire, null);
});

test("stopArrivalAlert alerts the next bus when the front bus is dropped while still minutes away", () => {
  const reg = stopReg({ alertWindow: 15 });
  const results = runStopPolls(reg, [
    [0, [svc("13", now + 120_000, now + 480_000)]],
    [130_000, [svc("13", now + 480_000)]],
    [160_000, [svc("13", now + 470_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.ok(results[1].fire);
  assert.equal(results[1].fire.n, 2);
  assert.equal(results[1].fire.buses[0].time, now + 480_000);
  assert.equal(results[2].fire, null);
});

test("stopArrivalAlert alerts a replacement bus whose ETA is re-estimated while it is still outside the window", () => {
  const results = runStopPolls(stopReg(), [
    [0, [svc("13", now + 60_000, now + 600_000)]],
    [100_000, [svc("13", now + 600_000)]],
    [150_000, [svc("13", now + 690_000)]],
    [400_000, [svc("13", now + 690_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.equal(results[1].fire, null);
  assert.equal(results[2].fire, null);
  assert.ok(results[3].fire);
  assert.equal(results[3].fire.n, 2);
});

test("stopArrivalAlert does not re-alert the front bus if it reappears after a dropout", () => {
  const reg = stopReg({ alertWindow: 15 });
  const results = runStopPolls(reg, [
    [0, [svc("13", now + 120_000, now + 480_000)]],
    [130_000, [svc("13", now + 480_000)]],
    [160_000, [svc("13", now + 170_000, now + 480_000)]],
  ]);
  assert.ok(results[1].fire);
  assert.equal(results[2].fire, null);
});

test("stopArrivalAlert alerts a bunched second bus that is more than a minute behind the first", () => {
  const results = runStopPolls(stopReg(), [
    [0, [svc("13", now + 50_000, now + 200_000)]],
    [10_000, [svc("13", now + 50_000, now + 200_000)]],
    [125_000, [svc("13", now + 200_000)]],
    [160_000, [svc("13", now + 200_000)]],
  ]);
  assert.ok(results[0].fire);
  assert.equal(results[1].fire, null);
  assert.ok(results[2].fire);
  assert.equal(results[2].fire.n, 2);
  assert.equal(results[3].fire, null);
});

test("stopArrivalAlert keeps stored bus tracking small and reads the older single-entry format", () => {
  let state = stopReg({ alertWindow: 10 });
  let clock = 0;
  for (let i = 0; i < 6; i += 1) {
    const result = stopArrivalAlert(state, [svc("13", now + clock + 60_000)], now + clock);
    state = { ...state, stopAlerts: result.stopAlerts };
    clock += 400_000;
  }
  assert.ok(state.stopAlerts.seen["13"].length <= 3);
  assert.ok(Object.keys(state.stopAlerts.seen).length <= 40);

  const legacy = stopReg({ stopAlerts: { count: 1, seen: { "13": { eta: now + 60_000, at: now } } } });
  const result = stopArrivalAlert(legacy, [svc("13", now + 70_000)], now + 20_000);
  assert.equal(result.fire, null);
});

test("stopsAway keeps the last stops of an over-long chain, ending at the target", () => {
  const long = Array.from({ length: 40 }, (_, i) => [1.3, 103.8 + i * 0.0036]);
  const parsed = parseRouteStops(long, 30);
  assert.equal(parsed.length, 30);
  assert.deepEqual(parsed[0], [1.3, roundTo(103.8 + 10 * 0.0036)]);
  assert.deepEqual(parsed[29], [1.3, roundTo(103.8 + 39 * 0.0036)]);
  const byService = parseStopRoutes({ "13": long });
  assert.equal(byService["13"].length, 16);
  assert.deepEqual(byService["13"][15], [1.3, roundTo(103.8 + 39 * 0.0036)]);
});

function roundTo(value) {
  return Math.round(value * 1e5) / 1e5;
}

test("stopsAway drops counts that are off-route or inconsistent with the polled ETA", () => {
  const nearTarget = { lat: 1.3000, lng: 103.8490 };
  assert.equal(stopsAway(nearTarget, straightRoute, { etaSeconds: 60 }), 1);
  assert.equal(stopsAway(nearTarget, straightRoute, { etaSeconds: 540 }), null);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8418 }, straightRoute, { etaSeconds: 20 }), null);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8454 }, straightRoute, { etaSeconds: 900 }), null);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.8454 }, straightRoute, { etaSeconds: 150 }), 2);
  assert.equal(stopsAway({ lat: 1.3000, lng: 103.85075 }, straightRoute, { etaSeconds: 600 }), null);
  assert.equal(stopsAway({ lat: 1.3027, lng: 103.8490 }, straightRoute, { etaSeconds: 60 }), null);
  assert.equal(stopsAway({ lat: 1.3014, lng: 103.8490 }, straightRoute, { etaSeconds: 60 }), 1);
  assert.equal(stopsAway({ lat: 1.3027, lng: 103.8508 }, straightRoute, { etaSeconds: 900 }), null);
  assert.equal(stopsAway({ lat: 1.3010, lng: 103.8390 }, straightRoute, { etaSeconds: 900 }), null);

  const wide = [[1.3, 103.8400], [1.3, 103.8445], [1.3, 103.8490]];
  assert.equal(stopsAway({ lat: 1.3, lng: 103.8445 }, wide, { etaSeconds: 540 }), null);
  assert.equal(stopsAway({ lat: 1.3, lng: 103.8445 }, wide, { etaSeconds: 150 }), 1);
});

test("stopName is cleaned of control characters and newlines", () => {
  const fields = alertFields({ alertToken: ALERT_TOKEN, stopName: "  Blk\n147\r\u0007\u202eHub\t " });
  assert.equal(fields.stopName, "Blk 147 Hub");
  assert.equal(stopAlertFields({ alertToken: ALERT_TOKEN, alertWindow: 3, stopName: "\n\t\u0000" }).stopName, null);
  assert.equal(stopAlertFields({ alertToken: ALERT_TOKEN, alertWindow: 3, stopName: "Opp Blk 5\u2028Line" }).stopName, "Opp Blk 5 Line");
});

test("stop alerts stay without mutable-content so they keep the app icon", () => {
  const payload = stopArrivalPayload({
    registration: { stopCode: "52051", stopName: "Blk 147" },
    id: "stop-12345678",
    fire: { n: 1, window: 3, buses: [{ service: "13", operator: "SBST", bus: makeBus(now + 60_000), time: now + 60_000 }] },
    now,
  });
  assert.equal("mutable-content" in payload.aps, false);
});

test("a service listed twice at the stop is judged on its soonest bus across both entries", () => {
  const reg = {
    kind: "stop",
    token: TOKEN,
    stopCode: "52051",
    stopName: "Blk 147",
    environment: "sandbox",
    expires: now + 1_200_000,
    createdAt: now - 60_000,
    alertToken: ALERT_TOKEN,
    alertWindow: 3,
  };
  const services = [
    { ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 600_000, { VisitNumber: "1" }), NextBus2: makeBus(now + 1_200_000, { VisitNumber: "1" }) },
    { ServiceNo: "13", Operator: "SBST", NextBus: makeBus(now + 90_000, { VisitNumber: "2" }) },
  ];
  const result = stopArrivalAlert(reg, services, now);
  assert.ok(result.fire);
  assert.deepEqual(result.fire.buses.map((bus) => [bus.service, bus.time]), [["13", now + 90_000]]);
  assert.equal(result.fire.buses[0].bus.VisitNumber, "2");
  assert.equal(Object.keys(result.stopAlerts.seen).length, 1);
  assert.equal(result.stopAlerts.seen["13"][0].eta, now + 90_000);
  assert.equal(result.stopAlerts.seen["13"][0].next, now + 600_000);

  const reversed = stopArrivalAlert(reg, [...services].reverse(), now);
  assert.deepEqual(reversed.fire.buses.map((bus) => bus.time), [now + 90_000]);

  const twin = stopArrivalAlert(reg, [services[1], services[1]], now);
  assert.equal(twin.stopAlerts.seen["13"][0].next, undefined);
});

test("routeStops is stored for a bus registration whether or not it has an alert token", () => {
  const stops = [[1.3000012, 103.8400012], [1.3000012, 103.8508012]];
  assert.deepEqual(alertFields({ routeStops: stops }).routeStops, [[1.3, 103.84], [1.3, 103.8508]]);
  assert.equal(alertFields({ routeStops: stops }).alertToken, null);
  assert.deepEqual(alertFields({ alertToken: ALERT_TOKEN, routeStops: stops }).routeStops, [[1.3, 103.84], [1.3, 103.8508]]);
  assert.equal(alertFields({ routeStops: [[1.3, 103.85]] }).routeStops, null);
  assert.equal(alertFields({ routeStops: "nope" }).routeStops, null);
  assert.equal(alertFields({}).routeStops, null);
});

const ENGLISH = {
  StopAlertTitleCode: "Stop %1$@",
  StopAlertNow1: "Bus %1$@ is arriving now.",
  StopAlertNow2: "Buses %1$@ and %2$@ are arriving now.",
  StopAlertNow3: "Buses %1$@, %2$@ and %3$@ are arriving now.",
  StopAlertNow4: "Buses %1$@, %2$@, %3$@ and %4$@ are arriving now.",
  StopAlertNow4More: "Buses %1$@, %2$@, %3$@, %4$@ and %5$@ more are arriving now.",
  StopAlertArrivesIn: "Bus %1$@ arrives in %2$@ min.",
  StopAlertThen1: "Then %1$@ in %2$@ min.",
  StopAlertThen2: "Then %1$@ in %2$@ min and %3$@ in %4$@ min.",
  StopAlertThen3: "Then %1$@ in %2$@ min, %3$@ in %4$@ min and %5$@ in %6$@ min.",
  StopAlertThen1More: "Then %1$@ in %2$@ min and %3$@ more.",
  StopAlertThen2More: "Then %1$@ in %2$@ min, %3$@ in %4$@ min and %5$@ more.",
  StopAlertThen3More: "Then %1$@ in %2$@ min, %3$@ in %4$@ min, %5$@ in %6$@ min and %7$@ more.",
  StopAlertThenMore: "Then %1$@ more.",
};

function localized(key, args) {
  const template = ENGLISH[key];
  assert.ok(template, `no English template for ${key}`);
  const count = (template.match(/%\d\$@/g) ?? []).length;
  assert.equal(args.length, count, `${key} takes ${count} arguments`);
  return template.replace(/%(\d)\$@/g, (_, index) => args[Number(index) - 1]);
}

function english(alert) {
  assert.equal("body" in alert, false);
  return [
    alert["subtitle-loc-key"] ? localized(alert["subtitle-loc-key"], alert["subtitle-loc-args"]) : null,
    localized(alert["loc-key"], alert["loc-args"]),
  ].filter(Boolean).join(" ");
}

test("a stop registration that says it has the alert keys gets loc keys, one that does not keeps the English body", () => {
  const entry = (service, ms) => ({ service, operator: "SBST", bus: makeBus(now + ms), time: now + ms });
  const buses = [entry("190", -10_000), entry("174", 120_000)];
  const send = (registration, list = buses) => stopArrivalPayload({ registration, id: "stop-12345678", fire: { n: 1, window: 15, buses: list }, now }).aps.alert;

  assert.deepEqual(send({ stopCode: "09047", stopName: "Orchard Stn", alertKeys: true }), {
    title: "Orchard Stn",
    "subtitle-loc-key": "StopAlertNow1",
    "subtitle-loc-args": ["190"],
    "loc-key": "StopAlertThen1",
    "loc-args": ["174", "2"],
  });
  assert.deepEqual(send({ stopCode: "09047", alertKeys: true }, buses.slice(0, 1)), {
    "title-loc-key": "StopAlertTitleCode",
    "title-loc-args": ["09047"],
    "loc-key": "StopAlertNow1",
    "loc-args": ["190"],
  });
  assert.deepEqual(send({ stopCode: "09047", stopName: "Orchard Stn" }), {
    title: "Orchard Stn",
    body: "Bus 190 is arriving now. Then 174 in 2 min.",
  });
  assert.equal(send({ stopCode: "09047" }, buses.slice(0, 1)).title, "Stop 09047");
});

test("the keyed stop alert reads exactly like the English body for every shape of alert", () => {
  const entry = (service, ms) => ({ service, operator: "SBST", bus: makeBus(now + ms), time: now + ms });
  const services = ["190", "174", "36", "77", "12", "7", "10e"];
  const shapes = [];
  for (let due = 0; due <= 6; due += 1) {
    for (let later = 0; later <= 6; later += 1) {
      if (due + later === 0 || due + later > services.length) continue;
      shapes.push([
        ...services.slice(0, due).map((service, index) => entry(service, -10_000 + index * 1_000)),
        ...services.slice(due, due + later).map((service, index) => entry(service, 60_000 * (index + 1))),
      ]);
    }
  }
  for (const buses of shapes) {
    const fire = { n: 1, window: 15, buses };
    const plain = stopArrivalPayload({ registration: { stopCode: "09047", stopName: "Orchard Stn" }, id: "stop-12345678", fire, now }).aps.alert.body;
    const keyed = stopArrivalPayload({ registration: { stopCode: "09047", stopName: "Orchard Stn", alertKeys: true }, id: "stop-12345678", fire, now }).aps.alert;
    assert.equal(english(keyed), plain);
  }
  assert.ok(shapes.length > 30);
});

test("stopAlertFields keeps the alert keys cap only when the build says it has them", () => {
  assert.equal(stopAlertFields({ caps: ["stopAlertKeys"] }).alertKeys, true);
  assert.equal(stopAlertFields({ caps: ["third"] }).alertKeys, null);
  assert.equal(stopAlertFields({ caps: "stopAlertKeys" }).alertKeys, null);
  assert.equal(stopAlertFields({}).alertKeys, null);
});

test("only keyed stop alerts ask the app to rewrite the times on arrival", () => {
  const entry = (service, ms) => ({ service, operator: "SBST", bus: makeBus(now + ms), time: now + ms });
  const fire = { n: 1, window: 15, buses: [entry("190", 120_000)] };
  const aps = (registration) => stopArrivalPayload({ registration, id: "stop-12345678", fire, now }).aps;
  assert.equal(aps({ stopCode: "09047", alertKeys: true })["mutable-content"], 1);
  assert.equal("mutable-content" in aps({ stopCode: "09047" }), false);
});

test("a bus alert can fire a number of stops before instead of minutes", () => {
  const reg = {
    token: TOKEN,
    alertToken: ALERT_TOKEN,
    service: "52",
    stopCode: "52051",
    stopName: "Blk 147",
    tracked: now + 300_000,
    since: now - 300_000,
    createdAt: now - 300_000,
    alertStopLeads: [1],
    alertStops: true,
    routeStops: straightRoute,
  };
  const far = { ServiceNo: "52", Operator: "SBST", NextBus: makeBus(now + 170_000, { Latitude: "1.3000", Longitude: "103.8454" }) };
  const first = arrivalAlert(reg, far, now);
  assert.equal(first.fire, null);
  const near = { ServiceNo: "52", Operator: "SBST", NextBus: makeBus(now + 150_000, { Latitude: "1.3000", Longitude: "103.8490" }) };
  const second = arrivalAlert({ ...reg, alerts: first.alerts }, near, now + 40_000);
  assert.ok(second.fire);
  assert.equal(second.fire.stage, "soon");
  assert.equal(second.fire.stopsAway, 1);
  const again = arrivalAlert({ ...reg, alerts: second.alerts }, near, now + 60_000);
  assert.equal(again.fire, null);
});

test("stop leads share the three-alert limit with minute leads", () => {
  const fields = alertFields({ alertToken: "ab".repeat(40), alertLeads: [5, 3], alertStopLeads: [1, 9, 3] });
  assert.deepEqual(fields.alertLeads, [5, 3]);
  assert.deepEqual(fields.alertStopLeads, [3]);
  assert.deepEqual(alertFields({ alertToken: "ab".repeat(40), alertStopLeads: [2] }).alertStopLeads, [2]);
});
