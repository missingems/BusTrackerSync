const test = require("node:test");
const assert = require("node:assert/strict");
const { next, arrivalAlert, nextStop, appleDate } = require("../src/state");
const { alertFields } = require("../src/alertFields");
const { memoryRef } = require("./support/memory-ref");
const { pollRound } = require("../src/poller");

const now = Date.parse("2026-12-13T08:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");
const bus = (ms, visit, extra = {}) => ({ EstimatedArrival: iso(ms), Load: "SEA", Type: "SD", ...(visit === undefined ? {} : { VisitNumber: visit }), ...extra });
const ALERT_TOKEN = "cd".repeat(40);
const registration = (extra = {}) => ({
  token: "ab".repeat(32),
  alertToken: ALERT_TOKEN,
  service: "15",
  stopCode: "83139",
  environment: "sandbox",
  tracked: now + 200_000,
  since: now - 60_000,
  createdAt: now - 60_000,
  ...extra,
});

const m = (n) => now + n * 60_000;
const two12 = { NextBus: bus(m(2), "2"), NextBus2: bus(m(5), "1"), NextBus3: bus(m(9), "2") };
const one21 = { NextBus: bus(m(3), "1"), NextBus2: bus(m(6), "2"), NextBus3: bus(m(10), "1") };

test("no visit follows the earliest bus whatever its visit", () => {
  const result = next(registration(), two12, now);
  assert.equal(result.tracked, m(2));
  assert.equal(result.contentState.arrival, appleDate(m(2)));
  assert.equal(result.contentState.following, appleDate(m(5)));
  assert.equal(result.contentState.third, appleDate(m(9)));
});

test("visit 1 on a 2,1,2 list shows only the first-visit bus", () => {
  const result = next(registration({ visit: 1, tracked: m(5) }), two12, now);
  assert.equal(result.tracked, m(5));
  assert.equal(result.contentState.arrival, appleDate(m(5)));
  assert.equal(result.contentState.following, undefined);
  assert.equal(result.contentState.third, undefined);
  assert.equal(result.following, null);
});

test("visit 2 on a 2,1,2 list shows the two second-visit buses", () => {
  const result = next(registration({ visit: 2 }), two12, now);
  assert.equal(result.tracked, m(2));
  assert.equal(result.contentState.arrival, appleDate(m(2)));
  assert.equal(result.contentState.following, appleDate(m(9)));
  assert.equal(result.contentState.third, undefined);
});

test("visit 1 and visit 2 on a 1,2,1 list", () => {
  const first = next(registration({ visit: 1, tracked: m(3) }), one21, now);
  assert.equal(first.contentState.arrival, appleDate(m(3)));
  assert.equal(first.contentState.following, appleDate(m(10)));
  const second = next(registration({ visit: 2, tracked: m(6) }), one21, now);
  assert.equal(second.contentState.arrival, appleDate(m(6)));
  assert.equal(second.contentState.following, undefined);
  assert.equal(next(registration(), one21, now).contentState.arrival, appleDate(m(3)));
});

test("a bus with a missing or empty VisitNumber counts as visit 1", () => {
  const list = { NextBus: bus(m(2), undefined), NextBus2: bus(m(4), ""), NextBus3: bus(m(6), "2") };
  const one = next(registration({ visit: 1, tracked: m(2) }), list, now);
  assert.equal(one.contentState.arrival, appleDate(m(2)));
  assert.equal(one.contentState.following, appleDate(m(4)));
  const two = next(registration({ visit: 2, tracked: m(6) }), list, now);
  assert.equal(two.contentState.arrival, appleDate(m(6)));
  assert.equal(two.contentState.following, undefined);
});

test("stops away follows the chosen visit's bus position", () => {
  const route = [[1.3000, 103.8400], [1.3000, 103.8436], [1.3000, 103.8472], [1.3000, 103.8508]];
  const located = (ms, visit, lng) => bus(ms, visit, { Latitude: "1.3000", Longitude: lng });
  const service = { NextBus: located(m(1), "2", "103.8490"), NextBus2: located(m(4), "1", "103.8418") };
  const away = (visit) => next(registration({ visit, routeStops: route, liveStops: true, tracked: visit === 2 ? m(1) : m(4) }), service, now).contentState.stopsAway;
  assert.equal(away(2), 1);
  assert.equal(away(1), 3);
});

test("only the other visit listed behaves like no bus for the service, never substituting", () => {
  const onlyFirst = { NextBus: bus(m(3), "1"), NextBus2: bus(m(6), "1") };
  const far = registration({ visit: 2, tracked: m(3), last: { arrival: m(3), following: null, load: "SEA", vehicle: "SD" }, lastPushAt: now - 10_000 });
  const gone = next(far, onlyFirst, now);
  assert.equal(gone.action, "update");
  assert.deepEqual(gone.last, { blank: true });
  assert.deepEqual(gone.contentState, { since: appleDate(now - 60_000), hasArrived: false });
  assert.deepEqual(gone, next(far, undefined, now));

  const near = registration({ visit: 2, tracked: now + 30_000, last: { arrival: now + 30_000, following: null, load: "SEA", vehicle: "SD" }, lastPushAt: now - 10_000 });
  const arrived = next(near, { NextBus: bus(m(3), "1") }, now);
  assert.equal(arrived.action, "end");
  assert.equal(arrived.contentState.hasArrived, true);
  assert.equal(arrived.contentState.arrival, appleDate(now + 30_000));
  assert.deepEqual(arrived, next(near, undefined, now));
});

const alertReg = (extra = {}) => registration({ since: now - 600_000, ...extra });

test("the single-bus arrival alert follows only the chosen visit", () => {
  const soon = { NextBus: bus(now + 20_000, "1"), NextBus2: bus(m(8), "2") };
  assert.equal(arrivalAlert(alertReg({ visit: 2 }), soon, now).fire, null);
  assert.equal(arrivalAlert(alertReg({ visit: 2 }), soon, now).alerts.follow, null);
  assert.equal(arrivalAlert(alertReg({ visit: 1 }), soon, now).fire.time, now + 20_000);
  assert.equal(arrivalAlert(alertReg(), soon, now).fire.time, now + 20_000);

  const second = { NextBus: bus(now + 40_000, "2"), NextBus2: bus(m(3), "1"), NextBus3: bus(m(9), "2") };
  const fire = arrivalAlert(alertReg({ visit: 2 }), second, now).fire;
  assert.equal(fire.time, now + 40_000);
  assert.deepEqual(fire.next, [m(9)]);
  assert.equal(arrivalAlert(alertReg({ visit: 1 }), second, now).fire, null);
});

test("the alert for the other visit never fires when only that visit is listed", () => {
  const onlyFirst = { NextBus: bus(now + 20_000, "1") };
  const result = arrivalAlert(alertReg({ visit: 2 }), onlyFirst, now);
  assert.equal(result.fire, null);
  assert.deepEqual(result.alerts, { count: 0, follow: null });
});

test("stop activities ignore visit", () => {
  const stop = { kind: "stop", token: "ab".repeat(32), stopCode: "83139", environment: "sandbox", expires: now + 600_000, createdAt: now - 1000, visit: 2 };
  const result = nextStop(stop, [{ ServiceNo: "15", ...two12 }], now);
  assert.equal(result.contentState.arrivals.length, 3);
  assert.equal(result.contentState.arrivals[0].time, appleDate(m(2)));
});

test("registration accepts visit 1 or 2 and drops anything else", () => {
  assert.equal(alertFields({ visit: 1 }).visit, 1);
  assert.equal(alertFields({ visit: 2 }).visit, 2);
  assert.equal(alertFields({}).visit, null);
  assert.equal(alertFields(undefined).visit, null);
  for (const bad of [0, 3, -1, 1.5, "1", "2", true, null, [], {}, NaN]) assert.equal(alertFields({ visit: bad }).visit, null, JSON.stringify(bad));
});

test("a polled round honours the stored visit end to end", async () => {
  const ref = memoryRef({ a: registration({ visit: 2, tracked: m(2) }), b: registration({ tracked: m(2) }) });
  const pushes = [];
  await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } },
    fetcher: async () => [{ ServiceNo: "15", ...one21 }],
    now: () => now,
    log: {},
  });
  assert.equal(ref.data.a.last.arrival, m(6));
  assert.equal(ref.data.b.last.arrival, m(3));
  assert.equal(ref.data.a.tracked, m(6));
});
