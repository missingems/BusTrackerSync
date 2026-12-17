const test = require("node:test");
const assert = require("node:assert/strict");
const { next, isNewBus, appleDate, staleDate, mergedService } = require("../src/state");
const crypto = require("node:crypto");
const { APNs, payloadFor, isGone } = require("../src/apns");
const { memoryRef } = require("./support/memory-ref");
const { pollRound, pollFor, fetchStop } = require("../src/poller");
const { alertFields: alertFieldsFor } = require("../src/alertFields");

const now = Date.parse("2026-11-02T08:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");
const bus = (ms, extra = {}) => ({ EstimatedArrival: iso(ms), Load: "SEA", Type: "SD", ...extra });
const registration = (extra = {}) => ({
  token: "ab".repeat(32),
  service: "15",
  stopCode: "83139",
  environment: "sandbox",
  tracked: now + 300_000,
  since: now - 60_000,
  createdAt: now - 60_000,
  ...extra,
});

test("dates use Apple's reference epoch", () => {
  assert.equal(appleDate(Date.parse("2001-01-01T00:00:00Z")), 0);
});

test("pushes the earliest bus with the one after it", () => {
  const result = next(registration(), { NextBus: bus(now + 120_000), NextBus2: bus(now + 320_000, { Load: "SDA", Type: "DD" }), NextBus3: bus(now + 900_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.tracked, now + 120_000);
  assert.deepEqual(result.contentState, {
    since: appleDate(now - 60_000),
    hasArrived: false,
    arrival: appleDate(now + 120_000),
    following: appleDate(now + 320_000),
    third: appleDate(now + 900_000),
    load: "SEA",
    vehicle: "SD",
  });
});

test("small shifts are not pushed until the re-push interval", () => {
  const last = { arrival: now + 300_000, following: null, load: "SEA", vehicle: "SD" };
  const service = { NextBus: bus(now + 303_000) };
  assert.equal(next(registration({ last, lastPushAt: now - 30_000 }), service, now).action, "none");
  assert.equal(next(registration({ last, lastPushAt: now - 130_000 }), service, now).action, "update");
  assert.equal(next(registration({ last, lastPushAt: now - 30_000 }), { NextBus: bus(now + 330_000) }, now).action, "update");
});

test("pushes when the minutes shown would change, so the Live Activity matches the app", () => {
  const last = { arrival: now + 300_000, following: null, load: "SEA", vehicle: "SD" };
  const service = { NextBus: bus(now + 300_000) };
  assert.equal(next(registration({ last, lastPushAt: now - 50_000 }), service, now).action, "none");
  assert.equal(next(registration({ last, lastPushAt: now - 70_000 }), service, now).action, "update");
  const final = { ...last, arrival: now + 50_000 };
  assert.equal(next(registration({ last: final, lastPushAt: now - 20_000, tracked: now + 50_000 }), { NextBus: bus(now + 50_000) }, now).action, "update");
  assert.equal(next(registration({ last: final, lastPushAt: now - 5_000, tracked: now + 50_000 }), { NextBus: bus(now + 50_000) }, now).action, "none");
});

test("pushes urgently once the bus reaches its arrival time, so the activity shows it has arrived", () => {
  const last = { arrival: now - 5_000, following: null, load: "SEA", vehicle: "SD" };
  const service = { NextBus: bus(now - 5_000) };
  const reached = next(registration({ last, lastPushAt: now - 70_000, tracked: now - 5_000 }), service, now);
  assert.equal(reached.action, "update");
  assert.equal(reached.urgent, true);
  assert.equal(next(registration({ last, lastPushAt: now - 3_000, tracked: now - 5_000 }), service, now).action, "none");
  const ahead = { ...last, arrival: now + 15_000 };
  assert.equal(next(registration({ last: ahead, lastPushAt: now - 40_000, tracked: now + 15_000 }), { NextBus: bus(now + 15_000) }, now).action, "none");
});

test("updates that change the minutes shown go out urgently, others don't", () => {
  const last = { arrival: now + 300_000, following: null, load: "SEA", vehicle: "SD" };
  assert.equal(next(registration({ last, lastPushAt: now - 70_000 }), { NextBus: bus(now + 300_000) }, now).urgent, true);
  assert.equal(next(registration({ last, lastPushAt: now - 30_000 }), { NextBus: bus(now + 245_000) }, now).urgent, true);
  assert.equal(next(registration({ last, lastPushAt: now - 30_000 }), { NextBus: bus(now + 303_000) }, now).urgent, false);
  assert.equal(next(registration({ last, lastPushAt: now - 30_000 }), { NextBus: bus(now + 303_000, { Load: "SDA" }) }, now).urgent, false);
});

test("moves on to the next bus once the first one has gone", () => {
  const result = next(registration({ tracked: now + 20_000 }), { NextBus: bus(now + 600_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.tracked, now + 600_000);
  assert.equal(result.contentState.hasArrived, false);
});

test("a bus that drops off the board shows again as soon as it reappears", () => {
  const result = next(registration({ tracked: now + 740_000 }), { NextBus: bus(now + 60_000), NextBus2: bus(now + 740_000), NextBus3: bus(now + 1_520_000) }, now);
  assert.equal(result.tracked, now + 60_000);
  assert.equal(result.contentState.following, appleDate(now + 740_000));
});

test("a bus that left more than 30 s ago is skipped", () => {
  assert.equal(next(registration({ tracked: now - 20_000 }), { NextBus: bus(now - 20_000), NextBus2: bus(now + 600_000) }, now).tracked, now - 20_000);
  assert.equal(next(registration({ tracked: now - 40_000 }), { NextBus: bus(now - 40_000), NextBus2: bus(now + 600_000) }, now).tracked, now + 600_000);
});

test("a due bus whose estimate slips by a minute is still shown", () => {
  assert.equal(next(registration({ tracked: now + 10_000 }), { NextBus: bus(now + 70_000) }, now).tracked, now + 70_000);
});

const polled = { arrival: now + 30_000, following: now + 600_000, load: "SDA", vehicle: "DD" };

test("a bus that vanishes after a polled ETA within 60 s ends as arrived, from polled data only", () => {
  const result = next(registration({ tracked: now + 30_000, last: polled, lastPushAt: now - 10_000 }), undefined, now);
  assert.equal(result.action, "end");
  assert.deepEqual(result.contentState, { since: appleDate(now - 60_000), hasArrived: true, arrival: appleDate(now + 30_000), load: "SDA", vehicle: "DD" });
  assert.equal(next(registration({ tracked: now + 59_000, last: polled }), undefined, now).action, "end");
  assert.equal(next(registration({ tracked: now - 5_000, last: polled }), undefined, now).contentState.hasArrived, true);
});

test("a bus that vanishes while its last polled ETA was 60 s or more away is not claimed as arrived", () => {
  const result = next(registration({ tracked: now + 60_000, last: { ...polled, arrival: now + 60_000 }, lastPushAt: now - 10_000 }), undefined, now);
  assert.equal(result.action, "update");
  assert.equal(result.urgent, true);
  assert.deepEqual(result.contentState, { since: appleDate(now - 60_000), hasArrived: false });
  assert.deepEqual(result.last, { blank: true });
  assert.equal(result.tracked, now + 60_000);
  assert.equal(result.nextPollAt, undefined);
  assert.equal(payloadFor(result, now).aps["stale-date"], now / 1000 + 180);
});

test("a tracked time that never came from a poll cannot claim arrival, so it blanks the activity instead", () => {
  const result = next(registration({ tracked: now + 10_000 }), undefined, now);
  assert.equal(result.action, "update");
  assert.deepEqual(result.contentState, { since: appleDate(now - 60_000), hasArrived: false });
});

test("a vanished bus is blanked once and then left alone until a bus is listed again", () => {
  const blanked = registration({ last: { blank: true }, lastPushAt: now - 5_000 });
  assert.equal(next(blanked, undefined, now).action, "none");
  assert.equal(next(blanked, { NextBus: bus(now + 400_000) }, now).action, "update");
  const back = next(blanked, { NextBus: bus(now + 400_000) }, now);
  assert.equal(back.urgent, true);
  assert.equal(back.contentState.arrival, appleDate(now + 400_000));
  assert.equal(next(blanked, { NextBus: { EstimatedArrival: "" } }, now).action, "none");
});

test("a blanked bus with no push for nearly the stale window ends instead of going stale", () => {
  const blanked = registration({ last: { blank: true }, lastPushAt: now - 150_000 });
  const result = next(blanked, undefined, now);
  assert.equal(result.action, "end");
  assert.equal(result.dismissalDate, now);
  assert.equal(next(registration({ last: { blank: true }, lastPushAt: now - 140_000 }), undefined, now).action, "none");
});

test("LTA down: a bus activity keeps its last polled times before the stale date and is never ended for the outage", async () => {
  const last = { arrival: now + 300_000, following: now + 900_000, third: null, stopsAway: 4, load: "SEA", vehicle: "SD" };
  const ref = memoryRef({ quiet: registration({ last, lastPushAt: now - 150_000 }), fresh: registration({ last, lastPushAt: now - 60_000 }) });
  const pushes = [];
  const options = { ref, accountKey: "k", apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } }, fetcher: async () => { throw new Error("LTA 503 for 83139"); }, log: {} };
  await pollRound({ ...options, now: () => now });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].id, "quiet");
  assert.equal(pushes[0].payload.aps.event, "update");
  const state = pushes[0].payload.aps["content-state"];
  assert.equal(state.arrival, appleDate(now + 300_000));
  assert.equal(state.following, appleDate(now + 900_000));
  assert.equal(state.stopsAway, undefined);
  assert.equal(ref.data.fresh.failingSince, now);
  assert.equal(ref.data.quiet.failingSince, now);
  await pollRound({ ...options, now: () => now + 600_000 });
  assert.ok(pushes.every((push) => push.payload.aps.event !== "end"));
  assert.deepEqual(Object.keys(ref.data).sort(), ["fresh", "quiet"]);
});

test("LTA down after the bus was due pushes nothing and keeps the activity rather than guessing or ending", async () => {
  const ref = memoryRef({ a: registration({ tracked: now - 90_000, last: { arrival: now - 90_000, following: null, load: "SEA", vehicle: "SD" }, lastPushAt: now - 150_000 }) });
  const pushes = [];
  await pollRound({ ref, accountKey: "k", apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } }, fetcher: async () => { throw new Error("LTA 503 for 83139"); }, now: () => now, log: {} });
  assert.equal(pushes.length, 0);
  assert.equal(ref.data.a.failingSince, now);
});

test("LTA refusing every poll of a new activity never ends it, and its first good poll pushes the times", async () => {
  const ref = memoryRef({ a: registration({ createdAt: now }) });
  const pushes = [];
  const apns = { send: async (push) => { pushes.push(push); return { status: 200 }; } };
  const refused = async () => { throw new Error("LTA 403 for 83139"); };
  for (let at = now; at <= now + 10 * 60_000; at += 20_000) {
    await pollRound({ ref, accountKey: "k", apns, fetcher: refused, now: () => at, log: {} });
  }
  assert.equal(pushes.length, 0);
  assert.ok(ref.data.a);
  const back = now + 10 * 60_000 + 20_000;
  await pollRound({ ref, accountKey: "k", apns, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(back + 120_000) }], now: () => back, log: {} });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].payload.aps.event, "update");
  assert.equal(pushes[0].payload.aps["content-state"].arrival, appleDate(back + 120_000));
  assert.equal(ref.data.a.failingSince ?? null, null);
});

test("during an LTA outage a replaced activity and one past 30 minutes still end, with the reason logged", async () => {
  const ref = memoryRef({ swapped: registration({ replaced: true }), old: registration({ createdAt: now - 31 * 60_000 }) });
  const lines = [];
  const pushes = [];
  await pollRound({ ref, accountKey: "k", apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } }, fetcher: async () => { throw new Error("LTA 403 for 83139"); }, now: () => now, log: { info: (line) => lines.push(line), warn() {} } });
  assert.equal(pushes.length, 2);
  assert.ok(pushes.every((push) => push.payload.aps.event === "end"));
  assert.ok(pushes.every((push) => !("why" in push.payload.aps)));
  assert.deepEqual(ref.data, {});
  assert.ok(lines.some((line) => line.includes("end (replaced) swapped")));
  assert.ok(lines.some((line) => line.includes("end (30 min limit) old")));
});

test("a start request with no bus is still refused, not blanked", () => {
  assert.equal(next({ tracked: now + 600_000, since: now, createdAt: now }, undefined, now).action, "none");
});

test("an LTA answer without Services is a failed fetch", async () => {
  const original = global.fetch;
  try {
    global.fetch = async () => ({ ok: true, json: async () => ({ "odata.metadata": "x" }) });
    await assert.rejects(fetchStop("83139", "k"), /without Services/);
    global.fetch = async () => ({ ok: true, json: async () => ({ Services: [] }) });
    assert.deepEqual(await fetchStop("83139", "k"), []);
  } finally {
    global.fetch = original;
  }
  const ref = memoryRef({ a: registration({ tracked: now + 10_000, last: polled }) });
  const stats = await pollRound({ ref, accountKey: "k", apns: { send: async () => assert.fail() }, fetcher: async () => { throw new Error("LTA answer without Services for 83139"); }, now: () => now, log: {} });
  assert.equal(stats.ltaErrors, 1);
  assert.ok(ref.data.a);
});

test("a vanished bus is blanked on the first successful poll, then not repeated", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 600_000, last: { arrival: now + 600_000, following: null, load: "SEA", vehicle: "SD" }, lastPushAt: now - 20_000 }) });
  const pushes = [];
  const options = { ref, accountKey: "k", apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } }, fetcher: async () => [{ ServiceNo: "16", NextBus: bus(now + 100_000) }], now: () => now, log: {} };
  await pollRound(options);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].priority, 10);
  assert.deepEqual(pushes[0].payload.aps["content-state"], { since: appleDate(now - 60_000), hasArrived: false });
  assert.deepEqual(ref.data.a.last, { blank: true });
  assert.equal(ref.data.a.lastPushAt, now);
  await pollRound({ ...options, now: () => now + 20_000 });
  assert.equal(pushes.length, 1);
  await pollRound({ ...options, now: () => now + 40_000, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 400_000) }] });
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].payload.aps["content-state"].arrival, appleDate(now + 400_000));
});

test("a Live Activity ends after 30 minutes", () => {
  const service = { NextBus: bus(now + 300_000) };
  assert.equal(next(registration({ createdAt: now - 29 * 60_000 }), service, now).action, "update");
  assert.equal(next(registration({ createdAt: now - 31 * 60_000 }), service, now).action, "end");
});

test("ends stale registrations", () => {
  const result = next(registration({ createdAt: now - 3 * 3600_000 }), { NextBus: bus(now + 300_000) }, now);
  assert.equal(result.action, "end");
  assert.equal(result.dismissalDate, now);
  assert.equal(result.contentState.hasArrived, false);
});

test("payload follows ActivityKit's push format", () => {
  const payload = payloadFor({ action: "update", contentState: { since: 1, hasArrived: false }, staleDate: now + 180_000 }, now);
  assert.deepEqual(payload, { aps: { timestamp: now / 1000, event: "update", "content-state": { since: 1, hasArrived: false }, "stale-date": now / 1000 + 180 } });
});

test("gone tokens are recognised", () => {
  assert.ok(isGone({ status: 410 }));
  assert.ok(isGone({ status: 400, reason: "BadDeviceToken" }));
  assert.ok(!isGone({ status: 429, reason: "TooManyRequests" }));
});


test("one LTA call per stop, pushes fan out per activity", async () => {
  const ref = memoryRef({
    a: registration(),
    b: registration({ service: "16" }),
    c: registration({ stopCode: "01012", createdAt: now - 31 * 60_000 }),
  });
  const calls = [];
  const pushes = [];
  const stats = await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { pushes.push(push); return { status: push.id === "b" ? 410 : 200 }; } },
    fetcher: async (stop) => {
      calls.push(stop);
      return stop === "83139"
        ? [{ ServiceNo: "15", NextBus: bus(now + 290_000) }, { ServiceNo: "16", NextBus: bus(now + 310_000) }]
        : [{ ServiceNo: "15", NextBus: bus(now + 700_000) }];
    },
    now: () => now,
  });
  assert.deepEqual(calls.sort(), ["01012", "83139"]);
  assert.equal(pushes.length, 3);
  assert.deepEqual(Object.keys(ref.data), ["a"]);
  assert.equal(ref.data.a.tracked, now + 290_000);
  assert.equal(stats.removed, 1);
  assert.equal(stats.ends, 1);
});

test("an LTA failure skips the stop instead of ending its activities", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 10_000 }) });
  const stats = await pollRound({ ref, accountKey: "k", apns: { send: async () => assert.fail() }, fetcher: async () => { throw new Error("down"); }, now: () => now, log: {} });
  assert.equal(stats.ltaErrors, 1);
  assert.ok(ref.data.a);
});

test("missing optional fields read back from the database don't count as changes", () => {
  const last = { arrival: now + 300_000 };
  const result = next(registration({ last, lastPushAt: now - 30_000 }), { NextBus: { EstimatedArrival: iso(now + 302_000) } }, now);
  assert.equal(result.action, "none");
});

test("a registration deleted mid-round is not recreated", async () => {
  const ref = memoryRef({ a: registration() });
  ref.beforeWrite = async (id) => delete ref.data[id];
  await pollRound({ ref, accountKey: "k", apns: { send: async () => ({ status: 200 }) }, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 290_000) }], now: () => now });
  assert.deepEqual(ref.data, {});
});

test("a re-registration with a new token mid-round is kept", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 10_000 }) });
  ref.beforeWrite = async (id) => { ref.data[id].token = "cd".repeat(32); };
  await pollRound({ ref, accountKey: "k", apns: { send: async () => ({ status: 200 }) }, fetcher: async () => [], now: () => now });
  assert.equal(ref.data.a.token, "cd".repeat(32));
});

test("a failed end push is retried, then given up", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 10_000, last: { arrival: now + 10_000, following: null, load: "SEA", vehicle: "SD" } }) });
  const options = { ref, accountKey: "k", apns: { send: async () => ({ status: 503, reason: "ServiceUnavailable" }) }, fetcher: async () => [], now: () => now, log: {} };
  await pollRound(options);
  assert.equal(ref.data.a.endAttempts, 1);
  await pollRound(options);
  await pollRound(options);
  assert.deepEqual(ref.data, {});
});

test("malformed registrations are removed without calling LTA", async () => {
  const ref = memoryRef({ a: { tracked: now } });
  const stats = await pollRound({ ref, accountKey: "k", apns: {}, fetcher: async () => assert.fail(), now: () => now });
  assert.equal(stats.removed, 1);
  assert.deepEqual(ref.data, {});
});

test("LTA calls are capped in flight", async () => {
  const data = {};
  for (let i = 0; i < 60; i++) data[`id-${i}`] = registration({ stopCode: String(10000 + i) });
  let inFlight = 0;
  let peak = 0;
  await pollRound({
    ref: memoryRef(data),
    accountKey: "k",
    apns: { send: async () => ({ status: 200 }) },
    fetcher: async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return [];
    },
    now: () => now,
  });
  assert.ok(peak <= 24, `peak ${peak}`);
});

test("stops that waited longest are polled first", async () => {
  const data = {
    "id-recent": registration({ stopCode: "10001", lastPushAt: now - 5_000 }),
    "id-new": registration({ stopCode: "10002" }),
    "id-old": registration({ stopCode: "10003", lastPushAt: now - 60_000 }),
  };
  const order = [];
  await pollRound({
    ref: memoryRef(data),
    accountKey: "k",
    apns: { send: async () => ({ status: 200 }) },
    fetcher: async (stopCode) => {
      order.push(stopCode);
      return [];
    },
    now: () => now,
  });
  assert.deepEqual(order, ["10002", "10003", "10001"]);
});

test("the APNs token is reused across clients within a 30-minute window", () => {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const make = () => new APNs({ key: privateKey, keyId: "KEY", teamId: "TEAM", topic: "t" });
  const start = Date.parse("2026-11-02T08:00:00Z");
  const first = make().token(start + 1000);
  assert.equal(make().token(start + 29 * 60_000), first);
  const later = make().token(start + 31 * 60_000);
  assert.notEqual(later, first);
  const iat = JSON.parse(Buffer.from(later.split(".")[1], "base64url")).iat;
  assert.equal(iat, (start + 30 * 60_000) / 1000);
});

test("the stale date only marks three minutes without a push", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(staleDate(now), now + 180_000);
});

test("a bus is polled every round however far away it is", () => {
  const far = next(registration({ tracked: now + 900_000 }), { NextBus: bus(now + 900_000) }, now);
  assert.equal(far.nextPollAt, null);
  const close = next(registration(), { NextBus: bus(now + 300_000) }, now);
  assert.equal(close.nextPollAt, null);
});

test("a far registration waits for its next poll without calling LTA", async () => {
  const ref = memoryRef({ a: registration({ nextPollAt: now + 30_000 }) });
  const stats = await pollRound({ ref, accountKey: "k", apns: { send: async () => assert.fail() }, fetcher: async () => assert.fail(), now: () => now });
  assert.equal(stats.waiting, 1);
  assert.equal(stats.soonest, now + 30_000);
});

test("polling a far bus leaves it due next round, and clears an old far-poll wait", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 900_000, nextPollAt: now }) });
  const options = { ref, accountKey: "k", apns: { send: async () => ({ status: 200 }) }, now: () => now };
  const stats = await pollRound({ ...options, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 900_000) }] });
  assert.equal(ref.data.a.nextPollAt ?? null, null);
  assert.equal(stats.soonest, now);
});

test("the poller stops early when every bus is far away", async () => {
  const ref = memoryRef({ a: registration({ nextPollAt: Date.now() + 600_000 }) });
  const rounds = await pollFor(58_000, 20, { ref, accountKey: "k", apns: {}, fetcher: async () => assert.fail() });
  assert.equal(rounds.length, 1);
});

test("a bus activity replaced by the subscriber's newer one ends and dismisses at once", () => {
  const result = next(registration({ tracked: now + 300_000, replaced: now - 1_000 }), { NextBus: bus(now + 300_000) }, now);
  assert.equal(result.action, "end");
  assert.equal(result.dismissalDate, now);
});

test("the first bus rolling over counts as one served and keeps the activity going", () => {
  const first = now - 40_000;
  const result = next(registration({ tracked: first, since: now - 600_000 }), { NextBus: bus(now + 240_000), NextBus2: bus(now + 900_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.served, 1);
  assert.equal(result.tracked, now + 240_000);
});

test("a slipping bus is not counted as served", () => {
  const result = next(registration({ tracked: now - 20_000 }), { NextBus: bus(now + 90_000) }, now);
  assert.equal(result.served, 0);
  const steady = next(registration({ tracked: now + 200_000 }), { NextBus: bus(now + 260_000) }, now);
  assert.equal(steady.served, 0);
});

test("a delayed bus whose estimate slips after its old time passed is the same bus", () => {
  const registered = registration({ tracked: now - 40_000, trackedFollowing: now + 300_000, since: now - 600_000 });
  const result = next(registered, { NextBus: bus(now + 60_000), NextBus2: bus(now + 300_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.served, 0);
  assert.equal(result.tracked, now + 60_000);
  assert.equal(result.following, now + 300_000);
});

test("the following bus becoming the leader is a real rollover", () => {
  const registered = registration({ tracked: now - 40_000, trackedFollowing: now + 300_000, since: now - 600_000 });
  const result = next(registered, { NextBus: bus(now + 310_000), NextBus2: bus(now + 900_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.served, 1);
  assert.equal(result.tracked, now + 310_000);
  assert.equal(result.following, now + 900_000);
});

test("a bus dropped from the feed just before its time is still counted as served", () => {
  const registered = registration({ tracked: now + 20_000, trackedFollowing: now + 320_000, served: 0, since: now - 600_000 });
  const result = next(registered, { NextBus: bus(now + 320_000), NextBus2: bus(now + 900_000) }, now);
  assert.equal(result.served, 1);
  assert.equal(result.action, "update");
});

test("a bus dropped from the feed long before its time is not counted as served", () => {
  const registered = registration({ tracked: now + 500_000, trackedFollowing: now + 800_000 });
  const result = next(registered, { NextBus: bus(now + 800_000) }, now);
  assert.equal(result.served, 0);
});

test("two buses already served end the activity even when the third has not arrived, showing the next bus", () => {
  const registered = registration({ tracked: now - 40_000, trackedFollowing: now + 300_000, served: 1, since: now - 900_000, last: { arrival: now - 40_000, following: now + 300_000, load: "SDA", vehicle: "DD" } });
  const result = next(registered, { NextBus: bus(now + 310_000), NextBus2: bus(now + 900_000) }, now);
  assert.equal(result.action, "end");
  assert.equal(result.contentState.hasArrived, true);
  assert.equal(result.contentState.arrival, appleDate(now - 40_000));
  assert.equal(result.contentState.load, "SDA");
  assert.equal(result.contentState.following, appleDate(now + 310_000));
  assert.equal(result.contentState.third, appleDate(now + 900_000));
  assert.equal(result.dismissalDate, now + 120_000);
});

test("identity rules: slips, rollovers and drops decided without a stored following bus", () => {
  const first = now - 40_000;
  assert.equal(isNewBus({ previous: first, following: null, chosen: now + 40_000, now }), false);
  assert.equal(isNewBus({ previous: first, following: null, chosen: now + 300_000, now }), true);
  assert.equal(isNewBus({ previous: now - 10_000, following: null, chosen: now + 300_000, now }), false);
  assert.equal(isNewBus({ previous: first, following: now + 300_000, chosen: now + 100_000, now }), false);
  assert.equal(isNewBus({ previous: first, following: now + 300_000, chosen: now + 340_000, now }), true);
  assert.equal(isNewBus({ previous: first, following: now + 300_000, chosen: first - 200_000, now }), false);
});

test("the activity ends with the arrived state when the second bus arrives", () => {
  const registered = registration({ tracked: now - 5_000, served: 1, since: now - 900_000 });
  const result = next(registered, { NextBus: bus(now - 5_000), NextBus2: bus(now + 700_000) }, now);
  assert.equal(result.action, "end");
  assert.equal(result.contentState.hasArrived, true);
  assert.equal(result.contentState.arrival, appleDate(now - 5_000));
  assert.equal(result.dismissalDate, now + 120_000);
});

test("the second bus not yet arrived keeps the activity going", () => {
  const registered = registration({ tracked: now + 100_000, served: 1 });
  const result = next(registered, { NextBus: bus(now + 100_000) }, now);
  assert.notEqual(result.action, "end");
  assert.equal(result.served, 1);
});

test("the second bus ends it in the same poll that rolls over from the first", () => {
  const result = next(registration({ tracked: now - 120_000, since: now - 900_000 }), { NextBus: bus(now - 10_000), NextBus2: bus(now + 600_000) }, now);
  assert.equal(result.action, "end");
  assert.equal(result.contentState.hasArrived, true);
});

test("the first bus arriving does not end the activity", () => {
  const result = next(registration({ tracked: now - 5_000 }), { NextBus: bus(now - 5_000), NextBus2: bus(now + 700_000) }, now);
  assert.equal(result.action, "update");
  assert.equal(result.served, 0);
});

test("a registration from an older app build without a served count follows the same rule", () => {
  const old = registration({ tracked: now - 5_000 });
  assert.equal("served" in old, false);
  assert.equal(next({ ...old, served: 1 }, { NextBus: bus(now - 5_000) }, now).action, "end");
  assert.equal(next(old, { NextBus: bus(now - 5_000) }, now).action, "update");
});

test("the poller remembers the served count and ends the activity after the second bus", async () => {
  const ref = memoryRef({ a: registration({ tracked: now - 40_000, since: now - 600_000 }) });
  const sent = [];
  const options = { ref, accountKey: "k", apns: { send: async (message) => { sent.push(message); return { status: 200 }; } }, now: () => now };
  await pollRound({ ...options, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 240_000) }] });
  assert.equal(ref.data.a.served, 1);
  assert.equal(ref.data.a.tracked, now + 240_000);
  const later = now + 250_000;
  await pollRound({ ...options, now: () => later, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 240_000) }] });
  assert.equal(ref.data.a, undefined);
  assert.equal(sent.at(-1).payload.aps.event, "end");
  assert.equal(sent.at(-1).payload.aps["content-state"].hasArrived, true);
});

test("the poller remembers the following bus so a slip is not mistaken for a rollover", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 60_000, since: now - 600_000 }) });
  const sent = [];
  const options = { ref, accountKey: "k", apns: { send: async (message) => { sent.push(message); return { status: 200 }; } }, now: () => now };
  await pollRound({ ...options, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(now + 60_000), NextBus2: bus(now + 360_000) }] });
  assert.equal(ref.data.a.trackedFollowing, now + 360_000);
  const later = now + 100_000;
  await pollRound({ ...options, now: () => later, fetcher: async () => [{ ServiceNo: "15", NextBus: bus(later + 100_000), NextBus2: bus(now + 360_000) }] });
  assert.equal(ref.data.a.served, 0);
  assert.equal(ref.data.a.tracked, later + 100_000);
});

test("a service listed twice is read as one list, soonest bus first", () => {
  const first = { ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 600_000, { VisitNumber: "1" }), NextBus2: bus(now + 1_200_000, { VisitNumber: "1" }) };
  const second = { ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 90_000, { VisitNumber: "2" }), NextBus2: bus(now + 700_000, { VisitNumber: "2" }) };
  const merged = mergedService([first, second], "15");
  assert.deepEqual([merged.NextBus, merged.NextBus2, merged.NextBus3].map((item) => item.EstimatedArrival), [iso(now + 90_000), iso(now + 600_000), iso(now + 700_000)]);
  assert.equal(mergedService([first], "15"), first);
  assert.equal(mergedService([first], "16"), undefined);
  assert.equal(mergedService([first, { ...first }], "15").NextBus3, undefined);
  const result = next(registration({ tracked: now + 600_000 }), merged, now);
  assert.equal(result.tracked, now + 90_000);
  assert.equal(result.contentState.arrival, appleDate(now + 90_000));
  assert.equal(result.contentState.following, appleDate(now + 600_000));
});

test("the bus activity follows the soonest bus of a service listed twice", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 600_000 }) });
  const pushes = [];
  await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } },
    fetcher: async () => [
      { ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 600_000), NextBus2: bus(now + 1_200_000) },
      { ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 90_000) },
    ],
    now: () => now,
    log: {},
  });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].payload.aps["content-state"].arrival, appleDate(now + 90_000));
  assert.equal(pushes[0].payload.aps["content-state"].following, appleDate(now + 600_000));
  assert.equal(ref.data.a.tracked, now + 90_000);
});

test("the single-bus arrival alert fires for the soonest bus of a service listed twice", async () => {
  const ref = memoryRef({ a: registration({ tracked: now + 600_000, alertToken: "cd".repeat(40), alertLeads: [0], alertStops: null }) });
  const sent = [];
  await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { sent.push(push); return { status: 200 }; } },
    fetcher: async () => [
      { ServiceNo: "15", Operator: "SBST", NextBus: bus(now + 600_000) },
      { ServiceNo: "15", Operator: "GAS", NextBus: bus(now + 30_000) },
    ],
    now: () => now,
    log: {},
  });
  const alerts = sent.filter((push) => push.pushType === "alert");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].payload.arrival.eta, Math.round((now + 30_000) / 1000));
  assert.equal(alerts[0].payload.arrival.operator, "GAS");
});

test("end conditions still fire while LTA is down, without any arrival data", async () => {
  const stopRegistration = (extra = {}) => ({ kind: "stop", token: "cd".repeat(32), stopCode: "83139", environment: "sandbox", expires: now + 600_000, createdAt: now - 60_000, ...extra });
  const ref = memoryRef({
    old: registration({ createdAt: now - 31 * 60_000, last: { arrival: now + 120_000, following: null, load: "SEA", vehicle: "SD" } }),
    replaced: registration({ replaced: true }),
    gone: registration({ tracked: now - 11 * 60_000 }),
    live: registration({ tracked: now + 120_000 }),
    stopOld: stopRegistration({ expires: now - 1_000, last: { x: { service: "15", time: now + 60_000 } } }),
    stopLive: stopRegistration(),
  });
  const pushes = [];
  const stats = await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } },
    fetcher: async () => { throw new Error("LTA 503 for 83139"); },
    now: () => now,
    log: {},
  });
  assert.equal(stats.ltaErrors, 1);
  assert.equal(stats.ends, 4);
  assert.deepEqual(Object.keys(ref.data).sort(), ["live", "stopLive"]);
  assert.equal(pushes.length, 4);
  for (const push of pushes) {
    assert.equal(push.payload.aps.event, "end");
    assert.equal(push.payload.aps["dismissal-date"], now / 1000);
  }
  const busEnds = pushes.filter((push) => push.payload.aps["content-state"].since !== undefined);
  assert.equal(busEnds.length, 3);
  for (const push of busEnds) {
    assert.deepEqual(Object.keys(push.payload.aps["content-state"]).sort(), ["hasArrived", "since"]);
    assert.equal(push.payload.aps["content-state"].hasArrived, false);
  }
  const stopEnd = pushes.find((push) => push.payload.aps["content-state"].arrivals);
  assert.deepEqual(stopEnd.payload.aps["content-state"], { arrivals: [] });
});

test("a failed end push during an LTA outage is retried and then given up", async () => {
  const ref = memoryRef({ a: registration({ createdAt: now - 31 * 60_000 }) });
  const options = { ref, accountKey: "k", apns: { send: async () => ({ status: 503, reason: "ServiceUnavailable" }) }, fetcher: async () => { throw new Error("down"); }, now: () => now, log: {} };
  await pollRound(options);
  assert.equal(ref.data.a.endAttempts, 1);
  await pollRound(options);
  await pollRound(options);
  assert.deepEqual(ref.data, {});
});

const route = [[1.3000, 103.8400], [1.3000, 103.8436], [1.3000, 103.8472], [1.3000, 103.8508]];
const located = (ms, lng, extra = {}) => bus(ms, { Latitude: "1.3000", Longitude: lng, ...extra });

test("the content state carries the third bus encoded like the second, and omits it when there is none", () => {
  const three = next(registration(), { NextBus: bus(now + 120_000), NextBus2: bus(now + 320_000), NextBus3: bus(now + 900_000) }, now).contentState;
  assert.equal(three.third, appleDate(now + 900_000));
  assert.equal(typeof three.third, typeof three.following);
  assert.equal(three.third - three.following, (900_000 - 320_000) / 1000);
  const two = next(registration(), { NextBus: bus(now + 120_000), NextBus2: bus(now + 320_000) }, now).contentState;
  assert.equal("third" in two, false);
  assert.equal("following" in two, true);
  const one = next(registration(), { NextBus: bus(now + 120_000) }, now).contentState;
  assert.equal("third" in one, false);
  assert.equal("following" in one, false);
});

test("stopsAway comes from the chosen bus's reported position and the stored route, and is omitted when it cannot be computed", () => {
  const withRoute = registration({ routeStops: route, liveStops: true });
  const service = (extra) => ({ NextBus: located(now + 75_000, "103.8490", extra), NextBus2: located(now + 400_000, "103.8418") });
  const result = next(withRoute, service(), now);
  assert.equal(result.contentState.stopsAway, 1);
  assert.equal(Number.isInteger(result.contentState.stopsAway), true);
  assert.equal(result.last.stopsAway, 1);

  assert.equal("stopsAway" in next(registration(), service(), now).contentState, false);
  assert.equal("stopsAway" in next(withRoute, { NextBus: bus(now + 75_000) }, now).contentState, false);
  assert.equal("stopsAway" in next(withRoute, { NextBus: located(now + 75_000, "103.8350") }, now).contentState, false);
  assert.equal("stopsAway" in next(withRoute, { NextBus: bus(now + 75_000, { Latitude: "0", Longitude: "0" }) }, now).contentState, false);
  assert.equal("stopsAway" in next(withRoute, { NextBus: located(now + 3_000_000, "103.8490") }, now).contentState, false);
  assert.equal(next(withRoute, { NextBus: located(now + 75_000, "103.8418") }, now).contentState.stopsAway, 3);
});

test("a change in the third bus or the stops away pushes an update", () => {
  const base = { arrival: now + 300_000, following: now + 600_000, third: now + 900_000, stopsAway: 3, load: "SEA", vehicle: "SD" };
  const reg = (last, extra = {}) => registration({ routeStops: route, liveStops: true, last, lastPushAt: now - 20_000, ...extra });
  const service = (third, lng = "103.8418") => ({ NextBus: located(now + 300_000, lng), NextBus2: bus(now + 600_000), ...(third ? { NextBus3: bus(third) } : {}) });
  assert.equal(next(reg(base), service(now + 900_000), now).action, "none");
  assert.equal(next(reg(base), service(now + 910_000), now).action, "none");
  assert.equal(next(reg(base), service(now + 960_000), now).action, "update");
  assert.equal(next(reg(base), service(null), now).action, "update");
  assert.equal(next(reg({ ...base, third: null }), service(now + 900_000), now).action, "update");
  assert.equal(next(reg(base), service(now + 900_000, "103.8454"), now).action, "update");
  assert.equal(next(reg(base), service(now + 900_000, "103.8454"), now).urgent, false);
  assert.equal(next(reg({ ...base, stopsAway: null }), service(now + 900_000), now).action, "update");
  const old = { arrival: now + 300_000, following: now + 600_000, load: "SEA", vehicle: "SD" };
  assert.equal(next(registration({ last: old, lastPushAt: now - 20_000 }), { NextBus: bus(now + 300_000), NextBus2: bus(now + 600_000) }, now).action, "none");
});

test("the pushed payload with every field stays far under the 4 KB Live Activity limit and decodes as plain JSON", () => {
  const result = next(registration({ routeStops: route, liveStops: true }), { NextBus: located(now + 75_000, "103.8490", { Load: "LSD", Type: "BD" }), NextBus2: bus(now + 400_000), NextBus3: bus(now + 900_000) }, now);
  const payload = payloadFor(result, now);
  const size = Buffer.byteLength(JSON.stringify(payload));
  assert.ok(size < 400, `payload ${size} bytes`);
  assert.deepEqual(Object.keys(payload.aps["content-state"]).sort(), ["arrival", "following", "hasArrived", "load", "since", "stopsAway", "third", "vehicle"]);
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
});

test("a polled round stores the third bus and stops away and sends them", async () => {
  const ref = memoryRef({ a: registration({ routeStops: route, liveStops: true }) });
  const pushes = [];
  await pollRound({
    ref,
    accountKey: "k",
    apns: { send: async (push) => { pushes.push(push); return { status: 200 }; } },
    fetcher: async () => [{ ServiceNo: "15", NextBus: located(now + 75_000, "103.8490"), NextBus2: bus(now + 400_000), NextBus3: bus(now + 900_000) }],
    now: () => now,
    log: {},
  });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].payload.aps["content-state"].stopsAway, 1);
  assert.equal(pushes[0].payload.aps["content-state"].third, appleDate(now + 900_000));
  assert.equal(ref.data.a.last.stopsAway, 1);
  assert.equal(ref.data.a.last.third, now + 900_000);
});

test("stops away is not pushed to a build that did not say it shows it", () => {
  const now = Date.now();
  const reg = { token: "t", service: "190", stopCode: "09047", environment: "production", since: now - 60_000, createdAt: now - 60_000, tracked: now + 75_000, routeStops: [[1.3, 103.84], [1.3, 103.85]] };
  const service = { NextBus: { EstimatedArrival: new Date(now + 75_000).toISOString(), Latitude: "1.3", Longitude: "103.8490" } };
  assert.equal("stopsAway" in next(reg, service, now).contentState, false);
  assert.equal(alertFieldsFor({ caps: ["third"] }).liveStops, null);
  assert.equal(alertFieldsFor({ caps: ["third", "stopsAway"] }).liveStops, true);
  assert.equal(alertFieldsFor({ caps: "stopsAway" }).liveStops, null);
});
