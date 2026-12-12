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
  assert.equal(
    payload.aps.alert.body,
    "Bus 13, 133 and Bus 145 are arriving in 3 min\n13: 1 min (1 stop) · 133: 2 min (2 stops) · 145: 3 min (3 stops)",
  );
  assert.equal(payload.arrival.kind, "stop");
  assert.equal(payload.arrival.buses.length, 3);
  assert.equal(payload.arrival.buses[1].stopsAway, 2);

  const headers = stopArrivalHeaders({ id: "stop-12345678", now });
  assert.match(headers["apns-collapse-id"], /^stop-arr-/);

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
  const second = stopArrivalAlert({ ...reg, stopAlerts: flicker2.stopAlerts }, fourthEnters, now + 80_000);
  assert.ok(second.fire);
  assert.deepEqual(second.fire.buses.map((b) => b.service), ["13", "133", "145", "52"]);
});

test("stopArrivalPayload formats single bus clearly with stops away", () => {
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
  assert.equal(payload.aps.alert.body, "Bus 13 is arriving in 2 min (2 stops away)");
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
