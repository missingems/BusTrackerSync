const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { arrivalAlert } = require("../src/state");
const { arrivalPayload, arrivalHeaders } = require("../src/apns");
const { alertFields } = require("../src/alertFields");
const { coordinate } = require("../src/ops");
const { memoryRef } = require("./support/memory-ref");
const { pollRound } = require("../src/poller");

const now = Date.parse("2026-12-06T08:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");
const bus = (ms, extra = {}) => ({ EstimatedArrival: iso(ms), Load: "SEA", Type: "SD", ...extra });
const ALERT_TOKEN = "cd".repeat(40);
const registration = (extra = {}) => ({
  token: "ab".repeat(32),
  alertToken: ALERT_TOKEN,
  stopName: "Orchard Stn",
  service: "15",
  stopCode: "83139",
  environment: "sandbox",
  tracked: now + 300_000,
  since: now - 300_000,
  createdAt: now - 300_000,
  ...extra,
});

function drive(initial, steps) {
  let current = initial;
  return steps.map(([at, service]) => {
    const result = arrivalAlert(current, service, at);
    current = { ...current, alerts: result.alerts };
    return result;
  });
}

const fired = (results) => results.map((result) => result.fire?.n ?? null);

test("no alert token means no alerts and no state", () => {
  const result = arrivalAlert(registration({ alertToken: null }), { NextBus: bus(now + 30_000) }, now);
  assert.deepEqual(result, { alerts: null, fire: null, changed: false });
});

test("a bus already arriving when the activity started is skipped silently", () => {
  const start = registration({ since: now - 30_000 });
  const result = arrivalAlert(start, { NextBus: bus(now + 20_000) }, now);
  assert.equal(result.fire, null);
  assert.equal(result.changed, true);
  assert.deepEqual(result.alerts, { count: 0, follow: now + 20_000 });
  const results = drive(start, [[now, { NextBus: bus(now + 20_000) }], [now + 10_000, { NextBus: bus(now + 20_000) }]]);
  assert.deepEqual(fired(results), [null, null]);
  assert.equal(results[1].changed, false);
});

test("seeding with no bus yet records that the check happened", () => {
  const result = arrivalAlert(registration(), { NextBus: bus(now + 300_000) }, now);
  assert.equal(result.fire, null);
  assert.equal(result.changed, true);
  assert.deepEqual(result.alerts, { count: 0, follow: null });
});

test("a bus that turns Arr after the start fires, even on the first poll", () => {
  const result = arrivalAlert(registration(), { NextBus: bus(now + 40_000) }, now);
  assert.equal(result.fire.n, 1);
  assert.equal(result.fire.time, now + 40_000);
  assert.deepEqual(result.alerts, { count: 1, follow: now + 40_000 });
});

test("a bus further than a minute away does not fire", () => {
  const result = arrivalAlert(registration({ alerts: { count: 0, follow: null } }), { NextBus: bus(now + 61_000) }, now);
  assert.equal(result.fire, null);
  assert.equal(result.changed, false);
});

test("Arr, then 2 min, then Arr again does not fire twice", () => {
  const results = drive(registration(), [
    [now, { NextBus: bus(now + 40_000) }],
    [now + 20_000, { NextBus: bus(now + 120_000) }],
    [now + 50_000, { NextBus: bus(now + 130_000) }],
    [now + 90_000, { NextBus: bus(now + 130_000) }],
  ]);
  assert.deepEqual(fired(results), [1, null, null, null]);
});

test("the next bus fires as number 2 once the first has departed", () => {
  const first = bus(now + 40_000);
  const second = bus(now + 500_000);
  const results = drive(registration(), [
    [now, { NextBus: first, NextBus2: second }],
    [now + 100_000, { NextBus: second }],
    [now + 400_000, { NextBus: second }],
    [now + 460_000, { NextBus: second }],
  ]);
  assert.deepEqual(fired(results), [1, null, null, 2]);
  assert.equal(results[3].fire.time, now + 500_000);
});

function firedWith(alertLimit) {
  let current = registration(alertLimit === undefined ? {} : { alertLimit });
  return [40_000, 400_000, 800_000, 1_200_000].map((offset) => {
    const at = now + offset;
    const result = arrivalAlert(current, { NextBus: bus(at + 30_000) }, at);
    current = { ...current, alerts: result.alerts };
    return result.fire?.n ?? null;
  });
}

test("at most three alerts fire by default", () => {
  assert.deepEqual(firedWith(undefined), [1, 2, 3, null]);
});

test("alertLimit 1 and 2 cap the alerts, and an oversized limit still means 3", () => {
  assert.deepEqual(firedWith(1), [1, null, null, null]);
  assert.deepEqual(firedWith(2), [1, 2, null, null]);
  assert.deepEqual(firedWith(3), [1, 2, 3, null]);
  assert.deepEqual(firedWith(9), [1, 2, 3, null]);
});

test("two buses on the board together give one alert until the first has left", () => {
  const board = { NextBus: bus(now + 40_000), NextBus2: bus(now + 130_000) };
  const results = drive(registration(), [
    [now, board],
    [now + 30_000, board],
    [now + 60_000, board],
    [now + 100_000, { NextBus: bus(now + 130_000) }],
    [now + 140_000, { NextBus: bus(now + 130_000) }],
  ]);
  assert.deepEqual(fired(results), [1, null, null, 2, null]);
});

test("a two minute headway gives each bus its own alert, up to the limit", () => {
  const headway = (limit) => {
    let current = registration(limit ? { alertLimit: limit } : {});
    const out = [];
    for (let at = now; at <= now + 560_000; at += 20_000) {
      const board = [40_000, 160_000, 280_000, 400_000, 520_000, 640_000].filter((offset) => now + offset >= at - 30_000).slice(0, 2).map((offset) => bus(now + offset));
      const result = arrivalAlert(current, { NextBus: board[0], NextBus2: board[1] }, at);
      current = { ...current, alerts: result.alerts };
      if (result.fire) out.push([result.fire.n, result.fire.time - now]);
    }
    return out;
  };
  assert.deepEqual(headway(), [[1, 40_000], [2, 160_000], [3, 280_000]]);
  assert.deepEqual(headway(2), [[1, 40_000], [2, 160_000]]);
});

test("a bus listed again after the followed one has left is a different bus", () => {
  const results = drive(registration(), [
    [now, { NextBus: bus(now + 40_000) }],
    [now + 75_000, { NextBus: bus(now + 140_000) }],
    [now + 90_000, { NextBus: bus(now + 140_000) }],
  ]);
  assert.deepEqual(fired(results), [1, null, 2]);
});

test("a bus that vanishes from the list frees the follow slot after it has left", () => {
  const results = drive(registration(), [
    [now, { NextBus: bus(now + 40_000) }],
    [now + 60_000, {}],
    [now + 90_000, { NextBus: bus(now + 600_000) }],
    [now + 570_000, { NextBus: bus(now + 600_000) }],
  ]);
  assert.deepEqual(fired(results), [1, null, null, 2]);
});

const fire = (extra = {}) => ({
  bus: bus(now + 40_000, { Latitude: "1.3000", Longitude: "103.8000", VisitNumber: "1", DestinationCode: "10009", ...extra }),
  time: now + 40_000,
  n: 2,
});

test("the alert payload carries loc keys, category, time-sensitive level and the arrival data", () => {
  const payload = arrivalPayload({ registration: registration(), id: "abc-12345678", fire: fire(), operator: "SBST" });
  assert.deepEqual(payload, {
    aps: {
      alert: { "title-loc-key": "ArrivalAlertTitle", "title-loc-args": ["15"], "loc-key": "ArrivalAlertBody", "loc-args": ["Orchard Stn"] },
      sound: "default",
      category: "BUS_ARRIVING",
      "mutable-content": 1,
      "thread-id": "arrival-abc-12345678",
      "interruption-level": "time-sensitive",
    },
    arrival: {
      id: "abc-12345678",
      service: "15",
      stopCode: "83139",
      eta: (now + 40_000) / 1000,
      lat: 1.3,
      lng: 103.8,
      operator: "SBST",
      load: "SEA",
      type: "SD",
      visit: 1,
      destination: "10009",
      n: 2,
      stage: "arr",
      lead: 0,
    },
  });
});

test("without a stop name the body uses the stop code, and a missing position omits lat and lng", () => {
  const payload = arrivalPayload({ registration: registration({ stopName: null }), id: "abc-12345678", fire: fire({ Latitude: "0", Longitude: "0" }), operator: null });
  assert.equal(payload.aps.alert["loc-key"], "ArrivalAlertBodyCode");
  assert.deepEqual(payload.aps.alert["loc-args"], ["83139"]);
  assert.equal("lat" in payload.arrival, false);
  assert.equal("lng" in payload.arrival, false);
  assert.equal(payload.arrival.operator, null);
});

test("collapse id stays within 64 bytes for the longest activity id, and expiry is three minutes", () => {
  const id = "A".repeat(64);
  const headers = arrivalHeaders({ id, fire: { n: 3 }, now });
  const digest = crypto.createHash("sha256").update(id).digest("hex").slice(0, 16);
  assert.equal(headers["apns-collapse-id"], `arr-${digest}-3`);
  assert.ok(Buffer.byteLength(headers["apns-collapse-id"]) <= 64);
  assert.equal(headers["apns-expiration"], String(now / 1000 + 180));
});

test("alert fields are validated, and a bad one is dropped instead of rejecting", () => {
  assert.deepEqual(alertFields({}), { alertToken: null, stopName: null, alertLimit: null, alertSoon: null, alertLeads: null, alertStopLeads: null, alertNext: null, alertLeave: null, alertWalk: null, alertStops: null, routeStops: null, visit: null, liveStops: null });
  assert.deepEqual(alertFields(undefined), { alertToken: null, stopName: null, alertLimit: null, alertSoon: null, alertLeads: null, alertStopLeads: null, alertNext: null, alertLeave: null, alertWalk: null, alertStops: null, routeStops: null, visit: null, liveStops: null });
  assert.deepEqual(alertFields({ alertToken: ALERT_TOKEN, stopName: "  Orchard Stn ", alertLimit: 2 }), { alertToken: ALERT_TOKEN, stopName: "Orchard Stn", alertLimit: 2, alertSoon: null, alertLeads: null, alertStopLeads: null, alertNext: null, alertLeave: null, alertWalk: null, alertStops: null, routeStops: null, visit: null, liveStops: null });
  assert.deepEqual(alertFields({ alertToken: ALERT_TOKEN }), { alertToken: ALERT_TOKEN, stopName: null, alertLimit: null, alertSoon: null, alertLeads: null, alertStopLeads: null, alertNext: null, alertLeave: null, alertWalk: null, alertStops: null, routeStops: null, visit: null, liveStops: null });
  assert.deepEqual(alertFields({ alertToken: null, alertLimit: 2 }), { alertToken: null, stopName: null, alertLimit: null, alertSoon: null, alertLeads: null, alertStopLeads: null, alertNext: null, alertLeave: null, alertWalk: null, alertStops: null, routeStops: null, visit: null, liveStops: null });
  for (const bad of ["xyz", "AB".repeat(40), "ab".repeat(101), "ab".repeat(31), 12, {}]) assert.equal(alertFields({ alertToken: bad, alertLimit: 2 }).alertToken, null);
  assert.equal(alertFields({ alertToken: "ab".repeat(32) }).alertToken, "ab".repeat(32));
  assert.equal(alertFields({ alertToken: "ab".repeat(100) }).alertToken, "ab".repeat(100));
  assert.equal(alertFields({ alertToken: "xyz", alertLimit: 2 }).alertLimit, null);
  assert.equal(alertFields({ stopName: "x".repeat(200) }).stopName, "x".repeat(80));
  assert.equal(alertFields({ stopName: `  ${"y".repeat(79)}  z` }).stopName, "y".repeat(79));
  assert.equal(alertFields({ stopName: 5 }).stopName, null);
  assert.equal(alertFields({ stopName: "   " }).stopName, null);
  for (const bad of [0, 4, -1, 1.5, "2", true]) assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertLimit: bad }).alertLimit, null);
  for (const good of [1, 2, 3]) assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertLimit: good }).alertLimit, good);
});

test("ops still exports coordinate", () => {
  assert.deepEqual(coordinate("1.3", "103.8"), { lat: 1.3, lng: 103.8 });
  assert.equal(coordinate("0", "0"), null);
});

function poll(data, services, apns, at = now) {
  return pollRound({ ref: memoryRef(data), accountKey: "k", apns, fetcher: async () => services, now: () => at, log: {} });
}

const arriving = [{ ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 40_000, { Latitude: "1.3", Longitude: "103.8" }) }];
const recorder = (sent, respond = () => ({ status: 200, reason: null })) => ({
  send: async (push) => {
    sent.push(push);
    return respond(push);
  },
});
const kinds = (sent) => sent.map((push) => push.pushType ?? "liveactivity");

test("poller sends one alert push with persisted state, and not again on the next poll", async () => {
  const data = { a: registration() };
  const sent = [];
  const stats = await poll(data, arriving, recorder(sent));
  const alert = sent.find((push) => push.pushType === "alert");
  const activity = sent.find((push) => push.pushType === undefined);
  assert.ok(alert && activity);
  assert.equal(alert.token, ALERT_TOKEN);
  assert.equal(alert.environment, "sandbox");
  assert.equal(alert.priority, 10);
  assert.equal(alert.payload.aps.category, "BUS_ARRIVING");
  assert.equal(alert.payload.arrival.operator, "SBST");
  assert.equal(alert.payload.arrival.n, 1);
  assert.ok(alert.headers["apns-collapse-id"].length <= 64);
  assert.equal(activity.token, "ab".repeat(32));
  assert.deepEqual(data.a.alerts, { count: 1, follow: now + 40_000 });
  assert.equal(stats.alerts, 1);
  await poll(data, arriving, recorder(sent), now + 5_000);
  assert.equal(kinds(sent).filter((kind) => kind === "alert").length, 1);
});

test("alert state is persisted before the alert is sent", async () => {
  const data = { a: registration() };
  let seen = null;
  const apns = {
    send: async (push) => {
      if (push.pushType === "alert") seen = structuredClone(data.a.alerts);
      return { status: 200 };
    },
  };
  await poll(data, arriving, apns);
  assert.deepEqual(seen, { count: 1, follow: now + 40_000 });
});

test("a poll that pushes nothing to the Live Activity still persists and sends the alert", async () => {
  const data = {
    a: registration({
      tracked: now + 40_000,
      last: { arrival: now + 40_000, following: null, load: "SEA", vehicle: "SD" },
      lastPushAt: now - 5_000,
      alerts: { count: 0, follow: null },
    }),
  };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  assert.deepEqual(kinds(sent), ["alert"]);
  assert.deepEqual(data.a.alerts, { count: 1, follow: now + 40_000 });
});

test("a failed alert is not retried, because the state was saved first", async () => {
  const data = { a: registration() };
  const first = await poll(data, arriving, recorder([], (push) => (push.pushType === "alert" ? { status: 503, reason: "ServiceUnavailable" } : { status: 200 })));
  assert.equal(first.alertFailures, 1);
  assert.equal(data.a.alertToken, ALERT_TOKEN);
  const sent = [];
  await poll(data, arriving, recorder(sent), now + 5_000);
  assert.equal(kinds(sent).filter((kind) => kind === "alert").length, 0);
});

test("a dead alert token clears only the alert token", async () => {
  const data = { a: registration() };
  await poll(data, arriving, recorder([], (push) => (push.pushType === "alert" ? { status: 410, reason: "Unregistered" } : { status: 200 })));
  assert.ok(data.a);
  assert.ok(!data.a.alertToken);
  assert.equal(data.a.token, "ab".repeat(32));
  assert.deepEqual(data.a.alerts, { count: 1, follow: now + 40_000 });
  assert.ok(data.a.last, "the Live Activity push still went through");
});

test("an ended Live Activity gets no alert and its registration is removed", async () => {
  const data = { a: registration() };
  const sent = [];
  const stats = await poll(data, arriving, recorder(sent, (push) => (push.pushType === "alert" ? { status: 200 } : { status: 410, reason: "Unregistered" })));
  assert.deepEqual(kinds(sent), ["liveactivity"]);
  assert.equal(data.a, undefined);
  assert.equal(stats.alerts, 0);
  assert.equal(stats.removed, 1);
});

test("a failed Live Activity push still lets the alert go", async () => {
  const data = { a: registration() };
  const sent = [];
  const stats = await poll(data, arriving, recorder(sent, (push) => (push.pushType === "alert" ? { status: 200 } : { status: 503, reason: "ServiceUnavailable" })));
  assert.ok(kinds(sent).includes("alert"));
  assert.equal(stats.failures, 1);
  assert.equal(stats.alerts, 1);
});

test("an alert that throws does not stop the Live Activity push", async () => {
  const data = { a: registration() };
  const sent = [];
  const apns = {
    send: async (push) => {
      if (push.pushType === "alert") throw new Error("socket closed");
      sent.push(push);
      return { status: 200 };
    },
  };
  const stats = await poll(data, arriving, apns);
  assert.equal(sent.length, 1);
  assert.equal(stats.alertFailures, 1);
  assert.equal(stats.updates, 1);
});

test("registrations without an alert token send no alert and store no alert state", async () => {
  const data = { a: registration({ alertToken: null }) };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  assert.deepEqual(kinds(sent), ["liveactivity"]);
  assert.equal(data.a.alerts, undefined);
});

test("no alert goes out for an activity that is ending", async () => {
  const data = { a: registration({ replaced: now - 1_000 }) };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  assert.deepEqual(kinds(sent), ["liveactivity"]);
});

test("alertLimit 1 stops after one alert across polls", async () => {
  const data = { a: registration({ alertLimit: 1 }) };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  const later = now + 400_000;
  await poll(data, [{ ServiceNo: "15", NextBus: bus(later + 30_000) }], recorder(sent), later);
  assert.equal(kinds(sent).filter((kind) => kind === "alert").length, 1);
  assert.equal(data.a.alerts.count, 1);
});

test("two overlapping rounds cannot both send: a changed alert state aborts the commit", async () => {
  const data = { a: registration() };
  const sent = [];
  const ref = memoryRef(data);
  let once = true;
  ref.beforeWrite = () => {
    if (!once) return;
    once = false;
    data.a.alerts = { count: 1, follow: now + 40_000 };
  };
  const stats = await pollRound({ ref, accountKey: "k", apns: recorder(sent), fetcher: async () => arriving, now: () => now, log: {} });
  assert.equal(kinds(sent).filter((kind) => kind === "alert").length, 0);
  assert.equal(stats.alerts, 0);
  assert.deepEqual(data.a.alerts, { count: 1, follow: now + 40_000 });
});

test("a node that is gone when the alert commits gets no alert and is not recreated", async () => {
  const data = { a: registration() };
  const sent = [];
  const ref = memoryRef(data);
  let once = true;
  ref.beforeWrite = (id) => {
    if (!once) return;
    once = false;
    delete data[id];
  };
  const stats = await pollRound({ ref, accountKey: "k", apns: recorder(sent), fetcher: async () => arriving, now: () => now, log: {} });
  assert.equal(kinds(sent).filter((kind) => kind === "alert").length, 0);
  assert.equal(stats.alerts, 0);
  assert.equal(data.a, undefined);
});

test("the Live Activity push is sent before the alert", async () => {
  const data = { a: registration() };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  assert.deepEqual(kinds(sent), ["liveactivity", "alert"]);
});

test("a stalled alert send times out without holding back the Live Activity push", async () => {
  const data = { a: registration() };
  const sent = [];
  const apns = {
    send: async (push) => {
      sent.push(push);
      return push.pushType === "alert" ? new Promise(() => {}) : { status: 200 };
    },
  };
  const stats = await pollRound({ ref: memoryRef(data), accountKey: "k", apns, fetcher: async () => arriving, alertTimeout: 30, now: () => now, log: {} });
  assert.deepEqual(kinds(sent), ["liveactivity", "alert"]);
  assert.equal(stats.updates, 1);
  assert.equal(stats.alerts, 0);
  assert.equal(stats.alertFailures, 1);
  assert.ok(data.a.last, "the Live Activity state was saved");
  assert.deepEqual(data.a.alerts, { count: 1, follow: now + 40_000 });
});

test("a failed Live Activity send still delivers the committed alert and does not stop the round", async () => {
  const data = { a: registration() };
  const sent = [];
  const apns = {
    send: async (push) => {
      sent.push(push);
      if (push.pushType !== "alert") throw new Error("session closed");
      return { status: 200 };
    },
  };
  const stats = await pollRound({ ref: memoryRef(data), accountKey: "k", apns, fetcher: async () => arriving, now: () => now, log: {} });
  assert.deepEqual(kinds(sent), ["liveactivity", "alert"]);
  assert.equal(stats.alerts, 1);
  assert.equal(stats.failures, 1);
});

const stages = (results) => results.map((result) => (result.fire ? `${result.fire.stage}${result.fire.n}` : null));
const early = (extra = {}) => registration({ alertSoon: true, ...extra });

test("with alertSoon a bus fires once inside three minutes and once at Arr, as one counted bus", () => {
  const eta = now + 400_000;
  const results = drive(early(), [
    [now, { NextBus: bus(eta) }],
    [eta - 170_000, { NextBus: bus(eta) }],
    [eta - 120_000, { NextBus: bus(eta) }],
    [eta - 50_000, { NextBus: bus(eta) }],
    [eta - 20_000, { NextBus: bus(eta) }],
  ]);
  assert.deepEqual(stages(results), [null, "soon1", null, "arr1", null]);
  assert.deepEqual(results[1].alerts, { count: 1, follow: eta, pending: [0] });
  assert.deepEqual(results[3].alerts, { count: 1, follow: eta });
});

test("without alertSoon nothing fires before Arr", () => {
  const eta = now + 400_000;
  const results = drive(registration(), [[eta - 170_000, { NextBus: bus(eta) }], [eta - 50_000, { NextBus: bus(eta) }]]);
  assert.deepEqual(stages(results), [null, "arr1"]);
});

test("tracking that starts inside the three minute window skips the early alert and still sends Arr", () => {
  const eta = now + 150_000;
  const results = drive(early({ since: now - 5_000 }), [[now, { NextBus: bus(eta) }], [eta - 40_000, { NextBus: bus(eta) }], [eta - 20_000, { NextBus: bus(eta) }]]);
  assert.deepEqual(stages(results), [null, "arr1", null]);
});

test("a bus that jumps straight to Arr sends only the Arr alert", () => {
  const eta = now + 400_000;
  const results = drive(early(), [[now, { NextBus: bus(eta) }], [eta - 30_000, { NextBus: bus(eta) }], [eta - 10_000, { NextBus: bus(eta) }]]);
  assert.deepEqual(stages(results), [null, "arr1", null]);
});

test("an estimate that drifts back out after the early alert does not fire it again", () => {
  const eta = now + 400_000;
  const results = drive(early(), [
    [now, { NextBus: bus(eta) }],
    [eta - 170_000, { NextBus: bus(eta) }],
    [eta - 150_000, { NextBus: bus(eta + 60_000) }],
    [eta - 100_000, { NextBus: bus(eta + 60_000) }],
    [eta + 20_000, { NextBus: bus(eta + 60_000) }],
  ]);
  assert.deepEqual(stages(results), [null, "soon1", null, null, "arr1"]);
});

test("a bus that leaves the feed after the early alert sends no Arr, and the next bus is number 2", () => {
  const eta = now + 400_000;
  const later = eta + 600_000;
  const results = drive(early(), [
    [now, { NextBus: bus(eta) }],
    [eta - 170_000, { NextBus: bus(eta) }],
    [eta - 40_000, { NextBus: bus(later) }],
    [eta + 40_000, { NextBus: bus(later) }],
    [later - 170_000, { NextBus: bus(later) }],
    [later - 30_000, { NextBus: bus(later) }],
  ]);
  assert.deepEqual(stages(results), [null, "soon1", null, null, "soon2", "arr2"]);
});

test("the early alert uses its own loc key with minutes, its own collapse id and expires by the arrival", () => {
  const eta = now + 170_000;
  const soon = { bus: bus(eta), time: eta, n: 1, stage: "soon", lead: 2 };
  const payload = arrivalPayload({ registration: registration(), id: "abc-12345678", fire: soon, operator: "SBST", now });
  assert.equal(payload.aps.alert["title-loc-key"], "ArrivalSoonTitle");
  assert.deepEqual(payload.aps.alert["title-loc-args"], ["15", "2"]);
  assert.equal(payload.arrival.stage, "soon");
  const headers = arrivalHeaders({ id: "abc-12345678", fire: soon, now });
  assert.ok(headers["apns-collapse-id"].startsWith("soon2-"));
  assert.equal(headers["apns-expiration"], String(eta / 1000));
  assert.notEqual(headers["apns-collapse-id"], arrivalHeaders({ id: "abc-12345678", fire: { ...soon, stage: "arr" }, now })["apns-collapse-id"]);
});

test("alertSoon is kept only as true with a valid token", () => {
  assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertSoon: true }).alertSoon, true);
  for (const bad of [false, 1, "true", null]) assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertSoon: bad }).alertSoon, null);
  assert.equal(alertFields({ alertSoon: true }).alertSoon, null);
});

test("poller sends the early alert, then Arr, and overlapping rounds cannot double send either", async () => {
  const eta = now + 170_000;
  const board = [{ ServiceNo: "15", Operator: "SBST", NextBus: bus(eta, { Latitude: "1.3", Longitude: "103.8" }) }];
  const data = { a: early({ tracked: eta }) };
  const sent = [];
  await poll(data, board, recorder(sent));
  await poll(data, board, recorder(sent), now + 5_000);
  await poll(data, board, recorder(sent), eta - 40_000);
  await poll(data, board, recorder(sent), eta - 30_000);
  const alerts = sent.filter((push) => push.pushType === "alert").map((push) => push.payload.arrival.stage);
  assert.deepEqual(alerts, ["soon", "arr"]);
  assert.deepEqual(data.a.alerts, { count: 1, follow: eta });
});

const leads = (list, extra = {}) => registration({ alertLeads: list, ...extra });
const leadsFired = (results) => results.map((result) => (result.fire ? result.fire.lead : null));

test("chosen reminders each fire once as the bus crosses them, most urgent only when several are crossed together", () => {
  const eta = now + 900_000;
  const results = drive(leads([4, 2, 0]), [
    [now, { NextBus: bus(eta) }],
    [eta - 290_000, { NextBus: bus(eta) }],
    [eta - 250_000, { NextBus: bus(eta) }],
    [eta - 170_000, { NextBus: bus(eta) }],
    [eta - 50_000, { NextBus: bus(eta) }],
    [eta - 10_000, { NextBus: bus(eta) }],
  ]);
  assert.deepEqual(leadsFired(results), [null, 4, null, 2, 0, null]);
  assert.deepEqual(results.map((result) => result.alerts.count), [0, 1, 1, 1, 1, 1]);
  const jump = drive(leads([4, 2, 0]), [[now, { NextBus: bus(eta) }], [eta - 100_000, { NextBus: bus(eta) }], [eta - 30_000, { NextBus: bus(eta) }]]);
  assert.deepEqual(leadsFired(jump), [null, 2, 0]);
});

test("a reminder list without arriving never sends Arr, and the next bus still counts as the next", () => {
  const eta = now + 900_000;
  const later = eta + 900_000;
  const results = drive(leads([5]), [
    [now, { NextBus: bus(eta) }],
    [eta - 350_000, { NextBus: bus(eta) }],
    [eta - 30_000, { NextBus: bus(eta) }],
    [eta + 40_000, { NextBus: bus(later) }],
    [later - 350_000, { NextBus: bus(later) }],
  ]);
  assert.deepEqual(leadsFired(results), [null, 5, null, null, 5]);
  assert.equal(results[4].fire.n, 2);
});

test("reminders already passed when tracking starts are skipped, later ones still fire", () => {
  const eta = now + 200_000;
  const results = drive(leads([10, 4, 0], { since: now - 5_000 }), [[now, { NextBus: bus(eta) }], [eta - 50_000, { NextBus: bus(eta) }]]);
  assert.deepEqual(leadsFired(results), [null, 0]);
  assert.deepEqual(results[0].alerts, { count: 1, follow: eta, pending: [0] });
});

test("alertLeads are validated, sorted, capped at three, and fall back to alertSoon or Arr", () => {
  const { alertLeadsFor } = require("../src/state");
  assert.deepEqual(alertFields({ alertToken: ALERT_TOKEN, alertLeads: [0, 4, 4, 21, -1, 1.5, "2", 10], alertNext: null }).alertLeads, [10, 4, 0]);
  assert.deepEqual(alertFields({ alertToken: ALERT_TOKEN, alertLeads: [0, 1, 3, 20, 5], alertNext: null }).alertLeads, [20, 5, 3]);
  assert.deepEqual(alertLeadsFor({ alertLeads: [1, 7, 0, 30], alertNext: null }), [7, 1, 0]);
  assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertLeads: [], alertNext: null }).alertLeads, null);
  assert.equal(alertFields({ alertLeads: [0], alertNext: null }).alertLeads, null);
  assert.deepEqual(alertLeadsFor({ alertLeads: [0, 4], alertNext: null }), [4, 0]);
  assert.deepEqual(alertLeadsFor({ alertSoon: true }), [2, 0]);
  assert.deepEqual(alertLeadsFor({}), [0]);
});

test("the reminder push says the minutes shown in the app and has its own collapse id per reminder", () => {
  const eta = now + 290_000;
  const fire = { bus: bus(eta), time: eta, n: 1, stage: "soon", lead: 4 };
  const payload = arrivalPayload({ registration: registration(), id: "abc-12345678", fire, operator: "SBST", now });
  assert.deepEqual(payload.aps.alert["title-loc-args"], ["15", "4"]);
  assert.equal(payload.arrival.lead, 4);
  assert.ok(arrivalHeaders({ id: "abc-12345678", fire, now })["apns-collapse-id"].startsWith("soon4-"));
});

test("with alertNext the body lists the next two buses after the alerted one", () => {
  const result = arrivalAlert(registration({ alerts: undefined }), { NextBus: bus(now + 20_000), NextBus2: bus(now + 200_000), NextBus3: bus(now + 620_000) }, now);
  assert.ok(result.fire);
  assert.deepEqual(result.fire.next, [now + 200_000, now + 620_000]);
  const payload = arrivalPayload({ registration: registration({ alertNext: true }), id: "abc-12345678", fire: result.fire, operator: "SBST", now });
  assert.equal(payload.aps.alert["loc-key"], "ArrivalAlertBodyNext2");
  assert.deepEqual(payload.aps.alert["loc-args"], ["Orchard Stn", "3", "10"]);
  const coded = arrivalPayload({ registration: registration({ alertNext: true, stopName: null }), id: "abc-12345678", fire: { ...result.fire, next: [now + 200_000] }, operator: "SBST", now });
  assert.equal(coded.aps.alert["loc-key"], "ArrivalAlertBodyCodeNext1");
  assert.deepEqual(coded.aps.alert["loc-args"], ["83139", "3"]);
});

test("without alertNext, or with no later bus, the body stays the plain stop line", () => {
  const withNext = { bus: bus(now + 20_000), time: now + 20_000, n: 1, stage: "arr", lead: 0, next: [now + 200_000] };
  const old = arrivalPayload({ registration: registration(), id: "abc-12345678", fire: withNext, operator: "SBST", now });
  assert.equal(old.aps.alert["loc-key"], "ArrivalAlertBody");
  assert.deepEqual(old.aps.alert["loc-args"], ["Orchard Stn"]);
  const none = arrivalPayload({ registration: registration({ alertNext: true }), id: "abc-12345678", fire: { ...withNext, next: [] }, operator: "SBST", now });
  assert.equal(none.aps.alert["loc-key"], "ArrivalAlertBody");
});

test("a reminder lists only buses later than the one it is about", () => {
  const soon = { bus: bus(now + 300_000), time: now + 300_000, n: 1, stage: "soon", lead: 5, next: [now + 330_000, now + 720_000] };
  const payload = arrivalPayload({ registration: registration({ alertNext: true }), id: "abc-12345678", fire: soon, operator: "SBST", now });
  assert.equal(payload.aps.alert["title-loc-key"], "ArrivalSoonTitle");
  assert.equal(payload.aps.alert["loc-key"], "ArrivalAlertBodyNext1");
  assert.deepEqual(payload.aps.alert["loc-args"], ["Orchard Stn", "12"]);
});

test("alertFields keeps alertNext only with a valid token", () => {
  assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertNext: true }).alertNext, true);
  assert.equal(alertFields({ alertToken: null, alertNext: true }).alertNext, null);
  assert.equal(alertFields({ alertToken: ALERT_TOKEN, alertNext: "yes" }).alertNext, null);
});

test("an alert due after a quiet spell checks the Live Activity first, and a swiped one gets no alert and is removed", async () => {
  const data = {
    a: registration({
      tracked: now + 40_000,
      last: { arrival: now + 40_000, following: null, load: "SEA", vehicle: "SD" },
      lastPushAt: now - 60_000,
      alerts: { count: 0, follow: null },
    }),
  };
  const sent = [];
  const stats = await poll(data, arriving, recorder(sent, (push) => (push.pushType === "alert" ? { status: 200 } : { status: 410, reason: "Unregistered" })));
  assert.deepEqual(kinds(sent), ["liveactivity"]);
  assert.equal(data.a, undefined);
  assert.equal(stats.alerts, 0);
  assert.equal(stats.removed, 1);
});

test("an alert due after a quiet spell on a live activity pushes the update and then the alert", async () => {
  const data = {
    a: registration({
      tracked: now + 40_000,
      last: { arrival: now + 40_000, following: null, load: "SEA", vehicle: "SD" },
      lastPushAt: now - 60_000,
      alerts: { count: 0, follow: null },
    }),
  };
  const sent = [];
  await poll(data, arriving, recorder(sent));
  assert.deepEqual(kinds(sent), ["liveactivity", "alert"]);
  assert.equal(data.a.lastPushAt, now);
});

test("a Live Activity push that APNs reports dead removes the registration and its alert settings", async () => {
  const data = { a: registration({ alertLeads: [2, 0], alertLimit: 3 }) };
  await poll(data, arriving, recorder([], (push) => (push.pushType === "alert" ? { status: 200 } : { status: 400, reason: "BadDeviceToken" })));
  assert.equal(data.a, undefined);
});

test("alertLeave and alertWalk are kept together, only with a valid token, and bad values become null", () => {
  const ok = { alertToken: ALERT_TOKEN, alertLeads: [10, 5, 0], alertNext: true, alertLeave: 5, alertWalk: 7 };
  const kept = alertFields(ok);
  assert.equal(kept.alertLeave, 5);
  assert.equal(kept.alertWalk, 7);
  assert.deepEqual(alertFields({ ...ok, alertToken: null }).alertLeave, null);
  assert.deepEqual(alertFields({ ...ok, alertToken: null }).alertWalk, null);
  assert.equal(alertFields({ ...ok, alertToken: "xyz" }).alertLeave, null);
  for (const bad of [0, -1, 21, 1.5, "5", true, null, 4, 30]) assert.equal(alertFields({ ...ok, alertLeave: bad }).alertLeave, null);
  for (const bad of [0, -1, 31, 2.5, "7", true, null, {}]) {
    const result = alertFields({ ...ok, alertWalk: bad });
    assert.equal(result.alertWalk, null);
    assert.equal(result.alertLeave, null);
    assert.equal(result.alertToken, ALERT_TOKEN);
  }
  assert.equal(alertFields({ ...ok, alertWalk: 1 }).alertWalk, 1);
  assert.equal(alertFields({ ...ok, alertWalk: 30 }).alertWalk, 30);
  assert.equal(alertFields({ ...ok, alertLeave: 10 }).alertLeave, 10);
  assert.equal(alertFields({ ...ok, alertLeave: 0, alertLeads: [0, 5] }).alertLeave, null);
  assert.equal(alertFields({ ...ok, alertLeave: 5, alertLeads: undefined }).alertLeave, null);
  assert.equal(alertFields({ ...ok, alertLeave: undefined }).alertWalk, null);
  assert.equal(alertFields({ ...ok, alertLeave: undefined }).alertLeads.length, 3);
  const cleared = alertFields({ alertToken: ALERT_TOKEN, alertLeads: [10, 5, 0], alertNext: true });
  assert.ok("alertLeave" in cleared && "alertWalk" in cleared);
  assert.equal(cleared.alertLeave, null);
  assert.equal(cleared.alertWalk, null);
});

const leaveFire = (extra = {}) => ({ bus: bus(now + 290_000), time: now + 290_000, n: 1, stage: "soon", lead: 5, next: [now + 500_000, now + 900_000], ...extra });
const leaving = (extra = {}) => registration({ alertLeads: [10, 5, 0], alertLeave: 5, alertWalk: 7, ...extra });

test("the leave reminder uses the Time to Leave keys with the walk and the polled minutes", () => {
  const plain = arrivalPayload({ registration: leaving({ alertNext: null }), id: "abc-12345678", fire: leaveFire(), operator: "SBST", now });
  assert.deepEqual(plain.aps.alert, { "title-loc-key": "ArrivalLeaveTitle", "title-loc-args": ["15"], "loc-key": "ArrivalLeaveBodyNext1", "loc-args": ["7", "Orchard Stn", "4"] });
  assert.equal(plain.arrival.leave, true);
  assert.equal(plain.arrival.walk, 7);
  assert.equal(plain.arrival.stage, "soon");
  assert.equal(plain.arrival.lead, 5);
  assert.equal(plain.aps.category, "BUS_ARRIVING");
  assert.equal(plain.aps["thread-id"], "arrival-abc-12345678");
  assert.equal(plain.aps["interruption-level"], "time-sensitive");
  const more = arrivalPayload({ registration: leaving({ alertNext: true }), id: "abc-12345678", fire: leaveFire(), operator: "SBST", now });
  assert.deepEqual(more.aps.alert, { "title-loc-key": "ArrivalLeaveTitle", "title-loc-args": ["15"], "loc-key": "ArrivalLeaveBodyNext2", "loc-args": ["7", "Orchard Stn", "4", "8"] });
  const coded = arrivalPayload({ registration: leaving({ alertNext: true, stopName: null }), id: "abc-12345678", fire: leaveFire(), operator: "SBST", now });
  assert.deepEqual(coded.aps.alert["loc-args"], ["7", "83139", "4", "8"]);
  const headers = arrivalHeaders({ id: "abc-12345678", fire: leaveFire(), now });
  assert.ok(headers["apns-collapse-id"].startsWith("soon5-"));
  assert.deepEqual(headers, arrivalHeaders({ id: "abc-12345678", fire: leaveFire(), now }));
});

test("a reminder that is not the leave lead, or an Arr alert, keeps the usual wording", () => {
  const other = arrivalPayload({ registration: leaving({ alertNext: true }), id: "abc-12345678", fire: leaveFire({ time: now + 590_000, bus: bus(now + 590_000), lead: 10, next: [now + 700_000, now + 900_000] }), operator: "SBST", now });
  assert.equal(other.aps.alert["title-loc-key"], "ArrivalSoonTitle");
  assert.deepEqual(other.aps.alert["title-loc-args"], ["15", "9"]);
  assert.equal(other.aps.alert["loc-key"], "ArrivalAlertBodyNext2");
  assert.deepEqual(other.aps.alert["loc-args"], ["Orchard Stn", "11", "15"]);
  assert.ok(!("leave" in other.arrival) && !("walk" in other.arrival));
  const arr = arrivalPayload({ registration: leaving({ alertLeave: 0 }), id: "abc-12345678", fire: { bus: bus(now + 20_000), time: now + 20_000, n: 1, stage: "arr", lead: 0 }, operator: "SBST", now });
  assert.equal(arr.aps.alert["title-loc-key"], "ArrivalAlertTitle");
  assert.ok(!("leave" in arr.arrival));
  const noWalk = arrivalPayload({ registration: leaving({ alertWalk: null }), id: "abc-12345678", fire: leaveFire(), operator: "SBST", now });
  assert.equal(noWalk.aps.alert["title-loc-key"], "ArrivalSoonTitle");
});

test("a registration without the leave fields gets exactly the old payload", () => {
  const fires = [leaveFire(), leaveFire({ lead: 10, time: now + 590_000 }), { bus: bus(now + 20_000), time: now + 20_000, n: 1, stage: "arr", lead: 0, next: [now + 200_000] }];
  for (const fired of fires) {
    for (const extra of [{}, { alertNext: true }, { alertNext: true, stopName: null }]) {
      const old = arrivalPayload({ registration: registration({ alertLeads: [10, 5, 0], ...extra }), id: "abc-12345678", fire: fired, operator: "SBST", now });
      const nulls = arrivalPayload({ registration: registration({ alertLeads: [10, 5, 0], alertLeave: null, alertWalk: null, ...extra }), id: "abc-12345678", fire: fired, operator: "SBST", now });
      assert.equal(JSON.stringify(nulls), JSON.stringify(old));
      assert.ok(!("leave" in old.arrival) && !("walk" in old.arrival));
      assert.ok(!old.aps.alert["title-loc-key"].startsWith("ArrivalLeave"));
    }
  }
});

test("single-bus arrival and leave pushes are mutable and carry service and operator for the plate icon", () => {
  const arr = arrivalPayload({ registration: registration(), id: "abc-12345678", fire: fire(), operator: "SMRT" });
  assert.equal(arr.aps["mutable-content"], 1);
  assert.equal(arr.arrival.service, "15");
  assert.equal(arr.arrival.operator, "SMRT");
  const leave = arrivalPayload({ registration: leaving({ alertNext: true }), id: "abc-12345678", fire: leaveFire(), operator: "TTS", now });
  assert.equal(leave.aps["mutable-content"], 1);
  assert.equal(leave.arrival.leave, true);
  assert.equal(leave.arrival.operator, "TTS");
  assert.ok(Buffer.byteLength(JSON.stringify(leave)) < 1500);
});

test("a followed bus whose ETA slips by minutes is not alerted again as a new bus", () => {
  const results = drive(registration(), [
    [now, { NextBus: bus(now + 50_000), NextBus2: bus(now + 600_000) }],
    [now + 40_000, { NextBus: bus(now + 250_000), NextBus2: bus(now + 600_000) }],
    [now + 100_000, { NextBus: bus(now + 240_000), NextBus2: bus(now + 590_000) }],
    [now + 180_000, { NextBus: bus(now + 230_000), NextBus2: bus(now + 590_000) }],
  ]);
  assert.deepEqual(fired(results), [1, null, null, null]);
});
