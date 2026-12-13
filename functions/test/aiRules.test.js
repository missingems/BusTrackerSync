const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryRef } = require("./support/memory-ref");
const { catalogue } = require("./support/catalogue");
const { makeAILinkHandler, signature, sweep } = require("../src/aiLink");
const { pollAIRules, singapore } = require("../src/aiRules");

const at = (day, time) => Date.parse(`2026-12-${day}T${time}:00+08:00`);
const MONDAY = (time = "07:45") => at("14", time);
const LINK = `link-${"a".repeat(36)}`;
const SECRET = `secret-${"x".repeat(40)}`;
const AI = `ai-link-secret-${"k".repeat(30)}`;
const TOKEN = "ab".repeat(40);
const DEVICE = "device-0001-abcdefgh";
const G1 = "grant-0001-abcdef";
const G2 = "grant-0002-abcdef";
const DAY = 24 * 3600 * 1000;

const favourites = {
  folders: [{
    name: "Home",
    stops: [
      { code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14", "174"], walk: 5 },
      { code: "83139", name: "Bedok Int", road: "Bedok Rd", services: ["8"] },
      { code: "01012", name: "Hotel Grand", road: "Victoria St", services: ["7"], walk: 4 },
    ],
  }],
};

const putBody = (extra = {}) => ({ link: LINK, secret: SECRET, alertToken: TOKEN, environment: "production", transaction: "pro", starter: null, device: DEVICE, allow: { alerts: true, live: true }, favourites, ...extra });

function fakeResponse() {
  const response = { statusCode: 200, payload: undefined };
  response.status = (code) => { response.statusCode = code; return response; };
  response.json = (value) => { response.payload = JSON.parse(JSON.stringify(value)); return response; };
  response.send = (value) => { response.payload = value; return response; };
  response.end = () => response;
  return response;
}

const catalogueData = catalogue();

async function setup({ time = "07:45" } = {}) {
  const first = { nullFirst: true };
  const data = { links: memoryRef({}, first), pairings: memoryRef({}, first), starters: memoryRef({}, first), rules: memoryRef({}, first) };
  const clock = { at: MONDAY(time) };
  const state = { catalogue: undefined, etas: { 14: [390] }, down: false, push: { status: 200, reason: null }, expires: null, revokeFails: false, hook: null };
  const pushes = [];
  const fetches = [];
  const warnings = [];
  const log = { info() {}, warn: (line) => warnings.push(line), error() {} };
  const board = () => Object.entries(state.etas).filter(([, etas]) => etas.length).map(([service, etas]) => ({
    ServiceNo: service,
    ...Object.fromEntries(etas.map((seconds, index) => [["NextBus", "NextBus2", "NextBus3"][index], { EstimatedArrival: new Date(clock.at + seconds * 1000).toISOString(), Load: "SEA", Type: "DD" }])),
  }));
  const fetchStop = async (code) => {
    fetches.push(code);
    const result = board();
    await state.hook?.(code);
    if (state.down) throw new Error(`LTA 503 for ${code}`);
    return result;
  };
  const makeAPNs = () => ({ send: async (message) => { pushes.push(message); return state.push; }, close() {} });
  const handler = makeAILinkHandler({
    links: () => data.links,
    pairings: () => data.pairings,
    starters: () => data.starters,
    ruleIndex: () => data.rules,
    proOwner: async (transaction) => (transaction === "pro" ? "owner1" : null),
    stops: async () => (state.catalogue === null ? null : catalogueData),
    proStatus: async (transaction) => ({ owner: transaction === "pro" ? "owner1" : null, expires: state.expires }),
    fetchStop,
    makeAPNs,
    revoke: async () => { if (state.revokeFails) throw new Error("down"); },
    secret: () => AI,
    reminders: () => true,
    now: () => clock.at,
    log,
    ids: (() => { let n = 0; return () => `r${++n}`; })(),
  });
  const call = async (method, body) => {
    const response = fakeResponse();
    await handler({ method, body, headers: {} }, response);
    return response;
  };
  const internal = async (body) => {
    const raw = Buffer.from(JSON.stringify(body));
    const response = fakeResponse();
    await handler({ method: "POST", rawBody: raw, headers: { "x-ai-signature": signature(AI, raw, clock.at) } }, response);
    return response.payload;
  };
  assert.equal((await call("PUT", putBody())).statusCode, 204);
  for (const grant of [G1, G2]) await internal({ op: "grant.created", link: LINK, grant, client: "Claude" });
  const rule = (extra = {}, grant = G1) => internal({ op: "tool.set_leave_reminder", link: LINK, grant, stop_code: "09037", service: "14", walk_minutes: 5, days: ["mon", "tue", "wed", "thu", "fri"], from: "07:30", to: "08:15", ...extra });
  const guarded = () => ({ child: (id) => data.links.child(id) });
  const tick = (extra = {}) => pollAIRules({ links: guarded, ruleIndex: () => data.rules, fetchStop, makeAPNs, now: () => clock.at, log, ...extra });
  const link = () => data.links.data[LINK];
  const gone = (id) => assert.ok(!link()?.rules?.[id] && !data.rules.data[id], `rule ${id} gone from both places`);
  return { data, clock, state, pushes, fetches, warnings, call, internal, rule, tick, link, gone, put: (extra) => call("PUT", putBody(extra)), handler };
}

test("creating a rule writes the link copy and the flat index together", async () => {
  const context = await setup();
  const made = await context.rule();
  assert.deepEqual(made, { id: "r1", summary: "Bus 14 at Orchard Stn, weekdays 07:30-08:15, 5 min walk" });
  assert.deepEqual(context.link().rules.r1, { stopCode: "09037", service: "14", name: "Orchard Stn", days: ["mon", "tue", "wed", "thu", "fri"], from: "07:30", to: "08:15", walk: 5, grant: G1, createdAt: MONDAY() });
  assert.deepEqual(context.data.rules.data.r1, { link: LINK, grant: G1, stop: "09037", service: "14", days: ["mon", "tue", "wed", "thu", "fri"], from: "07:30", to: "08:15", walk: 5, createdAt: MONDAY(), lastFired: null, pend: "07:30" });
  const listed = await context.internal({ op: "tool.list_leave_reminders", link: LINK, grant: G1 });
  assert.equal(listed.reminders[0].walk_minutes, 5);
});

test("a rule needs a walk time from the tool or the favourite, never an estimate", async () => {
  const context = await setup();
  assert.deepEqual(await context.rule({ stop_code: "83139", service: "8", walk_minutes: undefined }), { error: "walk_needed" });
  assert.deepEqual(context.data.rules.data, {});
  assert.equal((await context.rule({ walk_minutes: undefined })).id, "r1");
  assert.equal(context.data.rules.data.r1.walk, 5);
  assert.equal((await context.rule({ stop_code: "83139", service: "8", walk_minutes: 7 })).id, "r2");
  assert.equal(context.data.rules.data.r2.walk, 7);
  assert.equal((await context.rule({ walk_minutes: 9 })).id, "r3");
  assert.equal(context.data.rules.data.r3.walk, 9);
});

test("a link holds at most 5 rules, and a window never crosses midnight", async () => {
  const context = await setup();
  for (let i = 0; i < 5; i += 1) assert.ok((await context.rule()).id);
  assert.deepEqual(await context.rule(), { error: "too_many" });
  assert.equal(Object.keys(context.data.rules.data).length, 5);
  assert.deepEqual(await context.rule({ from: "23:30", to: "00:30" }), { error: "invalid", field: "time" });
  assert.deepEqual(await context.rule({ from: "07:30", to: "07:30" }), { error: "invalid", field: "time" });
  assert.deepEqual(await context.rule({ from: "00:00", to: "00:00" }), { error: "invalid", field: "time" });
});

test("it fires one leave-now push with the walk wording", async () => {
  const context = await setup();
  await context.rule();
  const stats = await context.tick();
  assert.equal(stats.fired, 1);
  assert.equal(context.pushes.length, 1);
  const [push] = context.pushes;
  assert.equal(push.token, TOKEN);
  assert.equal(push.pushType, "alert");
  assert.equal(push.priority, 10);
  assert.deepEqual(push.payload.aps.alert, {
    "title-loc-key": "AILeaveTitle",
    "title-loc-args": ["14", "6"],
    "loc-key": "AILeaveBodyWalk",
    "loc-args": ["5", "Orchard Stn"],
    "subtitle-loc-key": "AILeaveVia",
    "subtitle-loc-args": ["Claude"],
  });
  assert.equal(push.payload.aps.category, "BUS_ARRIVING");
  assert.equal(push.payload.arrival.ai, true);
  assert.equal(context.data.rules.data.r1.lastFired, "2026-12-14");
});

test("only a polled bus between walk and walk plus 2 minutes fires", async () => {
  const context = await setup();
  await context.rule();
  for (const seconds of [299, 480, 900, 60]) {
    context.state.etas = { 14: [seconds] };
    assert.equal((await context.tick()).fired, 0, `${seconds}s`);
  }
  assert.deepEqual(context.pushes, []);
  context.state.etas = { 14: [479] };
  assert.equal((await context.tick()).fired, 1);
  context.data.rules.data.r1.lastFired = null;
  context.data.rules.data.r1.pend = "07:30";
  context.state.etas = { 14: [300] };
  assert.equal((await context.tick()).fired, 1);
});

test("a bus that is already too close gives way to the next one that fits", async () => {
  const context = await setup();
  await context.rule();
  context.state.etas = { 14: [120, 360, 900] };
  assert.equal((await context.tick()).fired, 1);
  assert.equal(context.pushes[0].payload.arrival.eta, Math.round((context.clock.at + 360_000) / 1000));
  assert.deepEqual(context.pushes[0].payload.aps.alert["title-loc-args"], ["14", "6"]);
});

test("with no LTA data nothing is sent, and the next tick tries again", async () => {
  const context = await setup();
  await context.rule();
  context.state.down = true;
  const failed = await context.tick();
  assert.equal(failed.ltaErrors, 1);
  assert.deepEqual(context.pushes, []);
  assert.equal(context.data.rules.data.r1.lastFired, null);
  assert.ok(context.warnings.every((line) => !line.includes("09037")));
  context.state.down = false;
  context.state.etas = { 14: [] };
  assert.equal((await context.tick()).fired, 0);
  context.state.etas = { 174: [390] };
  assert.equal((await context.tick()).fired, 0);
  assert.deepEqual(context.pushes, []);
  context.state.etas = { 14: [390] };
  assert.equal((await context.tick()).fired, 1);
});

test("window edges: from is inclusive, to is exclusive, and the weekday counts", async () => {
  const context = await setup();
  await context.rule();
  context.state.etas = { 14: [] };
  const due = async (day, time) => {
    context.clock.at = at(day, time);
    return (await context.tick()).due;
  };
  assert.equal(await due("13", "07:45"), 0);
  assert.equal(await due("14", "07:29"), 0);
  assert.equal(await due("14", "07:30"), 1);
  assert.equal(await due("14", "08:14"), 1);
  assert.equal(await due("14", "08:15"), 0);
  assert.equal(await due("15", "07:45"), 1);
  assert.equal(await due("19", "07:45"), 0);
  assert.equal(await due("20", "07:45"), 0);
  assert.equal(await due("20", "07:46"), 0);
});

test("a window right at midnight follows Singapore's weekday, not UTC's", async () => {
  const context = await setup();
  await context.rule({ days: ["mon"], from: "00:10", to: "00:50" });
  await context.rule({ days: ["mon"], from: "23:00", to: "23:59" });
  context.state.etas = { 14: [] };
  const due = async (day, time) => {
    context.clock.at = at(day, time);
    return (await context.tick()).due;
  };
  assert.equal(await due("13", "23:30"), 0);
  assert.equal(await due("14", "00:30"), 1);
  assert.equal(await due("14", "23:58"), 1);
  assert.equal(await due("14", "23:59"), 0);
  assert.equal(await due("15", "00:00"), 0);
  assert.equal(await due("15", "00:30"), 0);
  assert.deepEqual(singapore(at("14", "00:00")), { day: "2026-12-14", weekday: "mon", minute: 0 });
  assert.deepEqual(singapore(at("14", "23:59")), { day: "2026-12-14", weekday: "mon", minute: 1439 });
});

test("a rule fires once per Singapore day, then again the next day", async () => {
  const context = await setup();
  await context.rule();
  assert.equal((await context.tick()).fired, 1);
  context.clock.at += 60_000;
  assert.equal((await context.tick()).fired, 0);
  context.clock.at += 60_000;
  assert.equal((await context.tick()).due, 0);
  assert.equal(context.pushes.length, 1);
  context.clock.at = at("15", "07:45");
  assert.equal((await context.tick()).fired, 1);
  assert.equal(context.data.rules.data.r1.lastFired, "2026-12-15");
  assert.equal(context.pushes.length, 2);
});

test("two ticks overlapping send one push", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" });
  context.state.etas = { 14: [390], 174: [390] };
  const stats = await Promise.all([context.tick(), context.tick(), context.tick()]);
  assert.equal(stats.reduce((sum, one) => sum + one.fired, 0), 2);
  assert.equal(context.pushes.length, 2);
});

test("a rule deleted between the read and the send is not sent", async () => {
  const context = await setup();
  await context.rule();
  context.state.hook = async () => {
    context.state.hook = null;
    assert.deepEqual(await context.internal({ op: "tool.delete_leave_reminder", link: LINK, grant: G1, id: "r1" }), { deleted: true });
  };
  const stats = await context.tick();
  assert.equal(stats.fired, 0);
  assert.deepEqual(context.pushes, []);
  context.gone("r1");
});

test("one LTA read serves every rule on a stop", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" });
  await context.rule({ stop_code: "01012", service: "7" });
  context.state.etas = { 14: [], 174: [], 7: [] };
  const stats = await context.tick();
  assert.equal(stats.due, 3);
  assert.deepEqual(context.fetches.sort(), ["01012", "09037"]);
});

test("rule pushes do not use the send_leave_alert budget", async () => {
  const context = await setup();
  await context.rule();
  await context.tick();
  assert.equal(context.link().counters.alert, undefined);
  assert.equal(context.link().counters.reads, undefined);
  assert.equal((await context.internal({ op: "tool.send_leave_alert", link: LINK, grant: G1, stop_code: "09037", service: "14" })).sent, true);
});

test("every re-check failure skips the push", async () => {
  const cases = {
    "alerts off": (context) => { context.link().allow.alerts = false; },
    "no alert token": (context) => { context.link().alertToken = null; },
    "pro expired": (context) => { context.link().proUntil = context.clock.at - 7 * DAY - 1; },
    "no owner": (context) => { context.link().owner = null; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const context = await setup();
    await context.rule();
    change(context);
    const stats = await context.tick();
    assert.equal(stats.fired, 0, name);
    assert.equal(stats.skipped, 1, name);
    assert.deepEqual(context.pushes, [], name);
    assert.ok(context.data.rules.data.r1, name);
    assert.equal(context.data.rules.data.r1.lastFired, null, name);
  }
  const grace = await setup();
  await grace.rule();
  grace.link().proUntil = grace.clock.at - 6 * DAY;
  assert.equal((await grace.tick()).fired, 1);
  const paid = await setup();
  paid.state.expires = paid.clock.at + DAY;
  await paid.put();
  await paid.rule();
  assert.equal(paid.link().proUntil, paid.clock.at + DAY);
  assert.equal((await paid.tick()).fired, 1);
});

test("a rule is deleted when its link or grant is gone", async () => {
  const cases = {
    "link missing": (context) => { delete context.data.links.data[LINK]; },
    "link revoking": (context) => { context.data.links.data[LINK] = { revoking: true, updatedAt: context.clock.at }; },
    "link expired": (context) => { context.link().updatedAt = context.link().usedAt = context.clock.at - 91 * DAY; },
    "grant missing": (context) => { delete context.link().clients[G1]; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const context = await setup();
    await context.rule();
    change(context);
    const stats = await context.tick();
    assert.equal(stats.fired, 0, name);
    assert.equal(stats.removed, 1, name);
    assert.deepEqual(context.pushes, [], name);
    context.gone("r1");
  }
  const orphan = await setup();
  await orphan.rule();
  delete orphan.link().rules.r1;
  assert.equal((await orphan.tick()).removed, 1);
  assert.deepEqual(orphan.data.rules.data, {});
});

test("a dead alert token is cleared and the link gets no more pushes this tick", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" });
  context.state.etas = { 14: [390], 174: [390] };
  context.state.push = { status: 410, reason: "Unregistered" };
  const stats = await context.tick();
  assert.equal(context.pushes.length, 1);
  assert.equal(stats.failed, 1);
  assert.equal(context.link().alertToken, null);
  assert.ok(context.link().rules.r1 && context.link().rules.r2);
});

test("a failed push is tried again on the next tick", async () => {
  const context = await setup();
  await context.rule();
  context.state.push = { status: 500, reason: "InternalServerError" };
  assert.equal((await context.tick()).fired, 0);
  assert.equal(context.data.rules.data.r1.lastFired, null);
  context.state.push = { status: 200, reason: null };
  context.clock.at += 60_000;
  assert.equal((await context.tick()).fired, 1);
  assert.equal(context.pushes.length, 2);
});

test("removing a client deletes only that client's rules, in both places", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ stop_code: "01012", service: "7" }, G2);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "remove", grant: G1 })).statusCode, 204);
  context.gone("r1");
  assert.ok(context.link().rules.r2 && context.data.rules.data.r2);
});

test("the Worker's grant.removed deletes that grant's rules", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" }, G2);
  assert.deepEqual(await context.internal({ op: "grant.removed", link: LINK, grant: G1 }), { ok: true });
  context.gone("r1");
  assert.ok(context.data.rules.data.r2);
  await context.internal({ op: "grant.removed", link: LINK, grant: G2 });
  assert.deepEqual(context.data.rules.data, {});
  assert.equal(context.link().rules, null);
});

test("DELETE removes every rule, and so does a tombstone", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" }, G2);
  assert.equal((await context.call("DELETE", { link: LINK, secret: SECRET })).statusCode, 204);
  assert.deepEqual(context.data.rules.data, {});
  assert.equal(context.link(), undefined);
  const again = await setup();
  await again.rule();
  await again.rule({ service: "174" }, G2);
  again.state.revokeFails = true;
  assert.equal((await again.call("DELETE", { link: LINK, secret: SECRET })).statusCode, 204);
  assert.equal(again.link().revoking, true);
  assert.equal(again.link().rules, undefined);
  assert.deepEqual(again.data.rules.data, {});
});

test("losing Pro deletes the rules too", async () => {
  const context = await setup();
  await context.rule();
  assert.equal((await context.put({ transaction: "free" })).statusCode, 403);
  assert.deepEqual(context.data.rules.data, {});
});

test("a PUT that no longer shares a stop or service keeps the rules and they still fire", async () => {
  const context = await setup();
  await context.rule();
  await context.rule({ service: "174" });
  await context.rule({ stop_code: "01012", service: "7" });
  await context.put({ favourites: { folders: [{ name: "Home", stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["174"], walk: 5 }] }] } });
  assert.deepEqual(Object.keys(context.data.rules.data).sort(), ["r1", "r2", "r3"]);
  await context.put({ favourites: undefined });
  assert.deepEqual(Object.keys(context.link().rules).sort(), ["r1", "r2", "r3"]);
  assert.equal((await context.tick()).fired, 1);
  assert.deepEqual(context.pushes[0].payload.aps.alert["loc-args"], ["5", "Orchard Stn"]);
});

test("a rule on a stop nobody shares fires with the catalogue name", async () => {
  const context = await setup();
  await context.put({ favourites: undefined });
  context.state.etas = { 7: [250] };
  assert.deepEqual((await context.rule({ stop_code: "01012", service: "7", walk_minutes: 4 })).summary, "Bus 7 at Hotel Grand, weekdays 07:30-08:15, 4 min walk");
  assert.equal((await context.tick()).fired, 1);
  assert.deepEqual(context.pushes[0].payload.aps.alert["loc-args"], ["4", "Hotel Grand"]);
  assert.deepEqual(await context.rule({ stop_code: "11111", service: "7", walk_minutes: 4 }), { error: "unknown_stop" });
});

test("the 90 day sweep and its tombstones delete the rules", async () => {
  for (const fail of [false, true]) {
    const context = await setup();
    await context.rule();
    await context.rule({ service: "174" }, G2);
    context.link().updatedAt = context.link().usedAt = context.link().keepAt = context.clock.at - 91 * DAY;
    const result = await sweep({ links: () => context.data.links, pairings: () => context.data.pairings, ruleIndex: () => context.data.rules, revoke: async () => { if (fail) throw new Error("down"); }, now: () => context.clock.at, log: { warn() {} } });
    assert.equal(result.expired, fail ? 0 : 1);
    assert.deepEqual(context.data.rules.data, {}, `fail ${fail}`);
    if (fail) assert.equal(context.link().revoking, true);
    else assert.equal(context.link(), undefined);
  }
});

test("the tick never reads all of /aiLinks and caps what it reads", async () => {
  const context = await setup();
  for (let i = 0; i < 3; i += 1) context.data.rules.data[`x${i}`] = { link: LINK, grant: G1, stop: `0900${i}`, service: "14", days: ["mon"], from: "07:30", to: "08:15", walk: 5, lastFired: null, pend: "07:30" };
  context.state.etas = { 14: [] };
  const logs = [];
  const log = { warn: (line) => logs.push(line) };
  const rules = await context.tick({ maxRules: 2, log });
  assert.equal(rules.rules, 2);
  assert.equal(rules.capped, true);
  assert.ok(logs.some((line) => line.includes("capped at 2 rules")));
  assert.equal(context.fetches.length, 2);
});

test("the tick reads at most 40 stops and rotates through the rest", async () => {
  const context = await setup();
  const total = 6;
  for (let i = 0; i < total; i += 1) context.data.rules.data[`x${i}`] = { link: LINK, grant: G1, stop: `0900${i}`, service: "14", days: ["mon"], from: "07:30", to: "08:15", walk: 5, lastFired: null, pend: "07:30" };
  context.state.etas = { 14: [] };
  const logs = [];
  const log = { warn: (line) => logs.push(line) };
  const seen = new Set();
  for (let minute = 0; minute < total; minute += 1) {
    context.clock.at = at("14", `07:${String(30 + minute).padStart(2, "0")}`);
    context.fetches.length = 0;
    const stats = await context.tick({ maxStops: 4, log });
    assert.equal(stats.stops, 4);
    assert.equal(stats.capped, true);
    assert.equal(context.fetches.length, 4);
    context.fetches.forEach((code) => seen.add(code));
  }
  assert.equal(seen.size, total);
  assert.ok(logs.some((line) => line.includes("capped at 4 stops")));
});

test("rules that already fired today cost no LTA read", async () => {
  const context = await setup();
  await context.rule();
  await context.tick();
  context.fetches.length = 0;
  context.clock.at += 60_000;
  const stats = await context.tick();
  assert.equal(stats.due, 0);
  assert.deepEqual(context.fetches, []);
});

const idle = (extra = {}) => ({ link: LINK, grant: G1, stop: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:15", walk: 5, createdAt: 1, lastFired: null, pend: "07:30", ...extra });

test("rules that fired or are idle today never crowd out a rule that is due", async () => {
  for (const [name, filler] of [["fired", { lastFired: "2026-12-14" }], ["weekend only", { days: ["sat", "sun"] }], ["window over", { to: "07:40" }]]) {
    const context = await setup();
    for (let i = 0; i < 600; i += 1) context.data.rules.data[`a${String(i).padStart(3, "0")}`] = idle(filler);
    await context.rule();
    const first = await context.tick();
    assert.equal(first.rules, 500, name);
    assert.equal(first.parked, 500, name);
    assert.equal(first.capped, true, name);
    const second = await context.tick();
    assert.equal(second.parked, 100, name);
    assert.equal(first.fired + second.fired, 1, name);
    assert.equal(context.pushes.length, 1, name);
    const third = await context.tick();
    assert.equal(third.rules, 0, name);
  }
});

test("a fired rule is parked out of the query and comes back the next day", async () => {
  const context = await setup();
  await context.rule();
  await context.tick();
  assert.equal(context.data.rules.data.r1.pend, "~2026-12-14");
  context.clock.at = at("14", "23:00");
  assert.equal((await context.tick()).unparked, 0);
  context.clock.at = at("15", "00:05");
  const stats = await context.tick();
  assert.equal(stats.unparked, 1);
  assert.equal(context.data.rules.data.r1.pend, "07:30");
  assert.equal(context.data.rules.data.r1.lastFired, "2026-12-14");
});

test("status 0 keeps the claim, so a possibly delivered push is not sent twice", async () => {
  const context = await setup();
  await context.rule();
  context.state.push = { status: 0, reason: "timeout" };
  const stats = await context.tick();
  assert.equal(stats.failed, 1);
  assert.equal(stats.retried, 0);
  assert.equal(context.data.rules.data.r1.lastFired, "2026-12-14");
  context.state.push = { status: 200, reason: null };
  context.clock.at += 60_000;
  assert.equal((await context.tick()).fired, 0);
  assert.equal(context.pushes.length, 1);
});

test("429 and 5xx give the day back, so the next tick tries again", async () => {
  for (const status of [429, 500, 503]) {
    const context = await setup();
    await context.rule();
    context.state.push = { status, reason: "x" };
    const stats = await context.tick();
    assert.equal(stats.failed, 1, String(status));
    assert.equal(stats.retried, 1, String(status));
    assert.equal(context.data.rules.data.r1.lastFired, null);
    assert.equal(context.data.rules.data.r1.pend, "07:30");
    context.state.push = { status: 200, reason: null };
    context.clock.at += 60_000;
    assert.equal((await context.tick()).fired, 1, String(status));
  }
});

test("a persistent 400 or 403 keeps the claim and is only counted", async () => {
  for (const status of [400, 403]) {
    const context = await setup();
    await context.rule();
    context.state.push = { status, reason: "BadCertificate" };
    const logs = [];
    const stats = await context.tick({ log: { warn: (line) => logs.push(line) } });
    assert.equal(stats.failed, 1);
    assert.equal(stats.retried, 0);
    assert.equal(context.data.rules.data.r1.lastFired, "2026-12-14");
    context.clock.at += 60_000;
    await context.tick();
    assert.equal(context.pushes.length, 1);
    assert.ok(logs.every((line) => !line.includes(LINK) && !line.includes(TOKEN)));
  }
});

test("a rule or grant removed after the claim means no push and the rule is gone", async () => {
  const removers = {
    "rule deleted": (context) => context.internal({ op: "tool.delete_leave_reminder", link: LINK, grant: G1, id: "r1" }),
    "grant removed": (context) => context.call("POST", { link: LINK, secret: SECRET, action: "remove", grant: G1 }),
    "grant removed by the Worker": (context) => context.internal({ op: "grant.removed", link: LINK, grant: G1 }),
  };
  for (const [name, remove] of Object.entries(removers)) {
    const context = await setup();
    await context.rule();
    let claimed = false;
    context.data.rules.afterWrite = async (id) => {
      if (claimed || context.data.rules.data[id]?.lastFired !== "2026-12-14") return;
      claimed = true;
      await remove(context);
    };
    const stats = await context.tick();
    assert.equal(claimed, true, name);
    assert.equal(stats.fired, 0, name);
    assert.deepEqual(context.pushes, [], name);
    context.gone("r1");
  }
});

test("after the claim, a link that no longer allows the push gives the day back", async () => {
  const context = await setup();
  await context.rule();
  let claimed = false;
  context.data.rules.afterWrite = async (id) => {
    if (claimed || context.data.rules.data[id]?.lastFired !== "2026-12-14") return;
    claimed = true;
    context.link().allow.alerts = false;
  };
  const stats = await context.tick();
  assert.equal(stats.skipped, 1);
  assert.deepEqual(context.pushes, []);
  assert.equal(context.data.rules.data.r1.lastFired, null);
  assert.equal(context.data.rules.data.r1.pend, "07:30");
});

test("the bus must still fit when the push is about to go out", async () => {
  const early = await setup();
  await early.rule();
  early.state.hook = async () => { early.clock.at += 120_000; };
  const first = await early.tick();
  assert.equal(first.fired, 0);
  assert.deepEqual(early.pushes, []);
  assert.equal(early.data.rules.data.r1.lastFired, null);

  const late = await setup();
  await late.rule();
  const base = late.clock.at;
  let calls = 0;
  const stats = await late.tick({ now: () => { calls += 1; return calls >= 3 ? base + 120_000 : base; } });
  assert.equal(stats.fired, 0);
  assert.equal(stats.retried, 1);
  assert.deepEqual(late.pushes, []);
  assert.equal(late.data.rules.data.r1.lastFired, null);
  assert.equal(late.data.rules.data.r1.pend, "07:30");

  const fresh = await setup();
  await fresh.rule();
  const start = fresh.clock.at;
  calls = 0;
  const ok = await fresh.tick({ now: () => { calls += 1; return calls >= 2 ? start + 90_000 : start; } });
  assert.equal(ok.fired, 1);
  assert.deepEqual(fresh.pushes[0].payload.aps.alert["title-loc-args"], ["14", "5"]);
});

test("the APNs client and payload are built before the day is claimed", async () => {
  const context = await setup();
  await context.rule();
  const stats = await context.tick({ makeAPNs: () => { throw new Error("no key"); } });
  assert.equal(stats.failed, 1);
  assert.equal(context.data.rules.data.r1.lastFired, null);
  context.clock.at += 60_000;
  assert.equal((await context.tick()).fired, 1);
});

test("a sweep that loses the race to a refresh keeps the rules", async () => {
  const context = await setup();
  await context.rule();
  context.link().updatedAt = context.link().usedAt = context.link().keepAt = context.clock.at - 91 * DAY;
  context.data.links.beforeWrite = async (id) => { context.data.links.data[id].updatedAt = context.clock.at; };
  const result = await sweep({ links: () => context.data.links, pairings: () => context.data.pairings, ruleIndex: () => context.data.rules, revoke: async () => {}, now: () => context.clock.at, log: { warn() {} } });
  assert.equal(result.expired, 0);
  assert.ok(context.link().rules.r1);
  assert.ok(context.data.rules.data.r1);
});

test("with AI_REMINDERS off the tick returns before touching the database", async () => {
  const context = await setup();
  await context.rule();
  const stats = await context.tick({ enabled: () => false, ruleIndex: () => { throw new Error("touched"); } });
  assert.deepEqual(stats, { skipped: true });
  assert.deepEqual(context.fetches, []);
  assert.deepEqual(context.pushes, []);
});

test("a rule push carries content-available and counts as use, at most once an hour", async () => {
  const context = await setup();
  await context.rule();
  context.link().usedAt = null;
  context.link().keepAt = 1;
  await context.tick();
  assert.equal(context.pushes[0].payload.aps["content-available"], 1);
  assert.equal(context.link().usedAt, context.clock.at);
  assert.equal(context.link().keepAt, context.clock.at);

  const recent = await setup();
  await recent.rule();
  const stamped = recent.clock.at - 10 * 60_000;
  recent.link().usedAt = stamped;
  await recent.tick();
  assert.equal(recent.pushes.length, 1);
  assert.equal(recent.link().usedAt, stamped);
});
