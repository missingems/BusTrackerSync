const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryRef } = require("./support/memory-ref");
const { makeStartHandler } = require("../src/watchStart");

const NOW = Date.parse("2026-12-05T12:00:00+08:00");
const STARTER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TOKEN = "ab".repeat(40);
const bus = (seconds) => ({ EstimatedArrival: new Date(NOW + seconds * 1000).toISOString(), Load: "SEA", Type: "DD" });
const board = [{ ServiceNo: "14", NextBus: bus(200), NextBus2: bus(800) }];
const start = { starter: STARTER, action: "start", stopCode: "09037", service: "14", stopName: "Orchard Stn", road: "Orchard Blvd", operatorCode: "SBST", destination: "Bedok Int" };

function fakeResponse() {
  const response = { statusCode: 0, payload: undefined };
  response.status = (code) => { response.statusCode = code; return response; };
  response.json = (value) => { response.payload = value; return response; };
  response.send = (value) => { response.payload = value; return response; };
  response.end = () => response;
  return response;
}

function setup({ services = board, owner = "owner1", push = { status: 200, reason: null } } = {}) {
  const data = { starters: memoryRef({}), owners: memoryRef({}), activities: memoryRef({}) };
  const sent = [];
  const clock = { at: NOW };
  const handler = makeStartHandler({
    starters: () => data.starters,
    owners: () => data.owners,
    activities: () => data.activities,
    proOwner: async (transaction) => (transaction === "pro" ? owner : null),
    fetchStop: async () => {
      if (services === null) throw new Error("down");
      return services;
    },
    makeAPNs: () => ({ send: async (message) => { sent.push(message); return push; }, close() {} }),
    now: () => clock.at,
  });
  const call = async (method, body, query) => {
    const response = fakeResponse();
    await handler({ method, body, query }, response);
    return response;
  };
  return { data, sent, clock, call };
}

const register = (context) => context.call("PUT", { starter: STARTER, token: TOKEN, environment: "production", transaction: "pro" });

test("registration needs Pro and a valid token", async () => {
  const context = setup();
  assert.equal((await context.call("PUT", { starter: STARTER, token: TOKEN, environment: "production", transaction: "free" })).statusCode, 403);
  assert.equal((await context.call("PUT", { starter: STARTER, token: "xyz", environment: "production", transaction: "pro" })).statusCode, 400);
  assert.equal((await context.call("PUT", { starter: "short", token: TOKEN, environment: "production", transaction: "pro" })).statusCode, 400);
  assert.equal((await register(context)).statusCode, 204);
  assert.equal(context.data.starters.data[STARTER].owner, "owner1");
});

test("losing Pro removes the starter", async () => {
  const context = setup();
  await register(context);
  await context.call("PUT", { starter: STARTER, token: TOKEN, environment: "production", transaction: "free" });
  assert.equal(context.data.starters.data[STARTER], undefined);
});

test("start sends a push the app's attributes and content state can decode", async () => {
  const context = setup();
  await register(context);
  const response = await context.call("POST", start);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.payload, { state: "started" });
  const [message] = context.sent;
  assert.equal(message.token, TOKEN);
  assert.equal(message.environment, "production");
  assert.equal(message.priority, 10);
  const aps = message.payload.aps;
  assert.equal(aps.event, "start");
  assert.equal(aps["attributes-type"], "BusActivityAttributes");
  assert.equal(aps["input-push-token"], 1);
  assert.deepEqual(aps.attributes, { service: "14", stopCode: "09037", stopName: "Orchard Stn", road: "Orchard Blvd", remote: true, operatorCode: "SBST", destination: "Bedok Int" });
  assert.equal(aps["content-state"].hasArrived, false);
  assert.equal(aps["content-state"].since, NOW / 1000 - 978307200);
  assert.equal(aps["content-state"].arrival, (NOW + 200_000) / 1000 - 978307200);
  assert.equal(aps["content-state"].following, (NOW + 800_000) / 1000 - 978307200);
  assert.ok(aps.alert.title && aps.alert.body);
  assert.ok(aps["stale-date"] > aps.timestamp);
});

test("start is refused for unknown starters, bad input, no bus and repeats", async () => {
  const context = setup();
  assert.equal((await context.call("POST", start)).statusCode, 404);
  await register(context);
  assert.equal((await context.call("POST", { ...start, stopCode: "9037" })).statusCode, 400);
  assert.equal((await context.call("POST", { ...start, stopName: "x".repeat(81) })).statusCode, 400);
  assert.equal((await context.call("POST", { ...start, service: "99" })).statusCode, 409);
  assert.equal(context.sent.length, 0);
  assert.equal((await context.call("POST", start)).statusCode, 200);
  assert.equal((await context.call("POST", start)).statusCode, 429);
  context.clock.at += 16_000;
  assert.equal((await context.call("POST", start)).statusCode, 200);
  assert.equal(context.sent.length, 2);
});

test("an old registration no longer starts anything", async () => {
  const context = setup();
  await register(context);
  context.clock.at += 46 * 24 * 3600 * 1000;
  assert.equal((await context.call("POST", start)).statusCode, 404);
  assert.equal(context.data.starters.data[STARTER], undefined);
});

test("a dead token removes the starter, other failures keep it", async () => {
  const dead = setup({ push: { status: 410, reason: "Unregistered" } });
  await register(dead);
  assert.equal((await dead.call("POST", start)).statusCode, 404);
  assert.equal(dead.data.starters.data[STARTER], undefined);
  const flaky = setup({ push: { status: 503, reason: "ServiceUnavailable" } });
  await register(flaky);
  assert.equal((await flaky.call("POST", start)).statusCode, 502);
  assert.ok(flaky.data.starters.data[STARTER]);
  const down = setup({ services: null });
  await register(down);
  assert.equal((await down.call("POST", start)).statusCode, 502);
});

test("stop marks the owner's activity as replaced", async () => {
  const context = setup();
  await register(context);
  context.data.owners.data.owner1 = "activity-1";
  context.data.activities.data["activity-1"] = { token: "t", nextPollAt: 5 };
  const response = await context.call("POST", { starter: STARTER, action: "stop" });
  assert.deepEqual(response.payload, { state: "stopped" });
  assert.equal(context.data.activities.data["activity-1"].replaced, NOW);
  assert.equal(context.data.activities.data["activity-1"].nextPollAt, null);
  delete context.data.owners.data.owner1;
  assert.deepEqual((await context.call("POST", { starter: STARTER, action: "stop" })).payload, { state: "none" });
});

test("delete forgets the starter", async () => {
  const context = setup();
  await register(context);
  assert.equal((await context.call("DELETE", null, { starter: STARTER })).statusCode, 204);
  assert.equal(context.data.starters.data[STARTER], undefined);
});

function withRevenueCat(reply) {
  const { makeProStatus } = require("../src/entitlement");
  const data = { starters: memoryRef({}), owners: memoryRef({}), activities: memoryRef({}) };
  const seen = [];
  const asked = [];
  const gate = { open: true };
  const status = makeProStatus({ secret: () => "sk_x", now: () => NOW, fetcher: async (url) => { seen.push(url); return reply(); }, allow: async (who) => { asked.push(who); return gate.open; } });
  const handler = makeStartHandler({
    starters: () => data.starters,
    owners: () => data.owners,
    activities: () => data.activities,
    proOwner: async (transaction) => (transaction === "pro" ? "owner1" : null),
    proStatus: status,
    fetchStop: async () => board,
    makeAPNs: () => ({ send: async () => ({ status: 200 }), close() {} }),
    now: () => NOW,
  });
  const call = async (method, body) => {
    const response = fakeResponse();
    await handler({ method, body, query: {}, ip: "7.7.7.7" }, response);
    return response;
  };
  return { data, seen, asked, gate, call };
}

const RC = `$RCAnonymousID:${"b2".repeat(16)}`;
const rcBody = (expires, extra = {}) => ({ ok: true, status: 200, json: async () => ({ request_date: new Date(NOW).toISOString(), subscriber: { original_app_user_id: RC, entitlements: expires === undefined ? {} : { pro: { expires_date: expires } } } }), ...extra });
const put = (extra = {}) => ({ starter: STARTER, token: TOKEN, environment: "production", transaction: "free", customer: RC, ...extra });

test("a RevenueCat customer registers a starter owned by the RevenueCat hash", async () => {
  const context = withRevenueCat(() => rcBody(new Date(NOW + 86_400_000).toISOString()));
  assert.equal((await context.call("PUT", put())).statusCode, 204);
  const stored = (await context.data.starters.child(STARTER).get()).val();
  assert.equal(stored.owner, require("node:crypto").createHash("sha256").update(`rc:${RC}`).digest("hex").slice(0, 32));
  assert.equal(stored.token, TOKEN);
  assert.equal(context.seen.length, 1);
});

test("an expired or missing RevenueCat entitlement is 403 and removes the starter", async () => {
  for (const reply of [() => rcBody(new Date(NOW - 1000).toISOString()), () => rcBody(undefined), () => ({ ok: false, status: 404, json: async () => ({}) })]) {
    const context = withRevenueCat(reply);
    await context.data.starters.child(STARTER).set({ token: TOKEN, environment: "production", owner: "x", updatedAt: NOW, lastStartAt: null });
    const response = await context.call("PUT", put());
    assert.equal(response.statusCode, 403);
    assert.equal((await context.data.starters.child(STARTER).get()).val(), null);
  }
});

test("a RevenueCat outage is 503 and keeps the existing starter", async () => {
  for (const reply of [() => ({ ok: false, status: 500, json: async () => ({}) }), () => { throw new Error("offline"); }]) {
    const context = withRevenueCat(reply);
    const record = { token: TOKEN, environment: "production", owner: "x", updatedAt: NOW, lastStartAt: null };
    await context.data.starters.child(STARTER).set(record);
    const response = await context.call("PUT", put());
    assert.equal(response.statusCode, 503);
    assert.deepEqual((await context.data.starters.child(STARTER).get()).val(), record);
  }
});

test("without a customer, or with a malformed one, the RevenueCat path is never touched", async () => {
  const context = withRevenueCat(() => rcBody(null));
  assert.equal((await context.call("PUT", put({ customer: undefined }))).statusCode, 403);
  assert.equal((await context.call("PUT", put({ customer: undefined, transaction: "pro" }))).statusCode, 204);
  for (const customer of ["x".repeat(121), 5, "$RCAnonymousID:abc", `$RCAnonymousID:${"B".repeat(32)}`, "$RCAnonymousID:" + "b2".repeat(16) + "\n"]) assert.equal((await context.call("PUT", put({ customer }))).statusCode, 403);
  assert.equal(context.seen.length, 0);
  assert.equal(context.asked.length, 0);
});

test("repeat PUTs reuse the cached RevenueCat answer, and a limited address gets 429 without losing the starter", async () => {
  const context = withRevenueCat(() => rcBody(new Date(NOW + 86_400_000).toISOString()));
  assert.equal((await context.call("PUT", put())).statusCode, 204);
  assert.equal((await context.call("PUT", put())).statusCode, 204);
  assert.equal(context.seen.length, 1);
  assert.deepEqual(context.asked, [{ ip: "7.7.7.7", scope: STARTER }]);
  const limited = withRevenueCat(() => rcBody(null));
  limited.gate.open = false;
  const record = { token: TOKEN, environment: "production", owner: "x", updatedAt: NOW, lastStartAt: null };
  await limited.data.starters.child(STARTER).set(record);
  assert.equal((await limited.call("PUT", put())).statusCode, 429);
  assert.equal(limited.seen.length, 0);
  assert.deepEqual((await limited.data.starters.child(STARTER).get()).val(), record);
});
