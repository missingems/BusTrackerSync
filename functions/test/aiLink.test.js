const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { memoryRef } = require("./support/memory-ref");
const { catalogue } = require("./support/catalogue");
const { makeAILinkHandler, makeRevoke, sweep, signature, leavePush } = require("../src/aiLink");

const NOW = Date.parse("2026-12-12T09:00:00+08:00");
const LINK = `link-${"a".repeat(36)}`;
const SECRET = `secret-${"x".repeat(40)}`;
const AI = `ai-link-secret-${"k".repeat(30)}`;
const STARTER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TOKEN = "ab".repeat(40);
const PUSH_TOKEN = "cd".repeat(40);
const DEVICE = "device-0001-abcdefgh";
const GRANT = "grant-0001-abcdef";
const REQUEST = "request-0123456789abcdef";
const RC = `$RCAnonymousID:${"a1".repeat(16)}`;
const UNLINKED_REPLY = { error: "unlinked" };
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");

const favourites = {
  folders: [
    { name: "Home", stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14", "174"], walk: 5 }, { code: "83139", name: "Bedok Int", road: "Bedok Rd", services: ["8"] }] },
    { name: "Work", stops: [{ code: "01012", name: "Hotel Grand", road: "Victoria St", services: ["7"] }] },
  ],
};

const putBody = (extra = {}) => ({ link: LINK, secret: SECRET, alertToken: TOKEN, environment: "production", transaction: "pro", starter: STARTER, device: DEVICE, allow: { alerts: true, live: true }, favourites, ...extra });

function fakeResponse() {
  const response = { statusCode: 200, payload: undefined };
  response.status = (code) => { response.statusCode = code; return response; };
  response.json = (value) => { response.payload = JSON.parse(JSON.stringify(value)); return response; };
  response.send = (value) => { response.payload = value; return response; };
  response.end = () => response;
  return response;
}

const catalogueData = catalogue();

function setup({ owner = "owner1", aiSecret = AI } = {}) {
  const first = { nullFirst: true };
  const data = { links: memoryRef({}, first), pairings: memoryRef({}, first), starters: memoryRef({}, first), rules: memoryRef({}, first) };
  const clock = { at: NOW };
  const pushes = [];
  const revokes = [];
  const fetches = [];
  const state = { status: null, catalogue: undefined, reminders: true, revokeFails: false, lta: "ok", push: { status: 200, reason: null }, services: null };
  const bus = (seconds, load = "SEA", type = "DD") => ({ EstimatedArrival: new Date(clock.at + seconds * 1000).toISOString(), Load: load, Type: type });
  state.services = () => [
    { ServiceNo: "14", Operator: "SBST", NextBus: bus(200, "SEA", "DD"), NextBus2: bus(500, "SDA", "SD"), NextBus3: bus(900, "LSD", "BD") },
    { ServiceNo: "174", NextBus: bus(70) },
    { ServiceNo: "99", NextBus: bus(60) },
  ];
  const handler = makeAILinkHandler({
    links: () => data.links,
    pairings: () => data.pairings,
    starters: () => data.starters,
    ruleIndex: () => data.rules,
    proOwner: async (transaction) => (transaction === "pro" ? owner : null),
    proStatus: async (transaction, customer, extra) => (state.status ? state.status(transaction, customer, extra) : { owner: transaction === "pro" ? owner : null, expires: null }),
    stops: async () => (state.catalogue === null ? null : catalogueData),
    fetchStop: async (code) => {
      fetches.push(code);
      if (state.lta === "down") throw new Error(`LTA 503 for ${code}`);
      return state.services();
    },
    makeAPNs: () => ({ send: async (message) => { pushes.push(message); return state.push; }, close() {} }),
    revoke: async (body) => {
      revokes.push(body);
      if (state.revokeFails) throw new Error("down");
    },
    secret: () => aiSecret,
    reminders: () => state.reminders,
    now: () => clock.at,
    log: { info() {}, warn() {}, error() {} },
    ids: (() => { let n = 0; return () => `rule${++n}`; })(),
  });
  const call = async (method, body) => {
    const response = fakeResponse();
    await handler({ method, body, headers: {} }, response);
    return response;
  };
  const internal = async (body, { at = clock.at, key = AI, header, method = "POST" } = {}) => {
    const raw = Buffer.from(JSON.stringify(body));
    const response = fakeResponse();
    await handler({ method, rawBody: raw, headers: { "x-ai-signature": header ?? signature(key, raw, at) } }, response);
    return response;
  };
  const tool = async (op, body = {}) => (await internal({ op, link: LINK, grant: GRANT, ...(op === "tool.set_leave_reminder" ? { walk_minutes: 5 } : {}), ...body })).payload;
  const record = () => data.links.data[LINK];
  return { data, clock, pushes, revokes, fetches, state, handler, call, internal, tool, record, bus };
}

async function linked(options) {
  const context = setup(options);
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  await context.data.starters.child(STARTER).set({ token: PUSH_TOKEN, environment: "production", owner: options?.owner ?? "owner1", updatedAt: NOW, lastStartAt: null });
  assert.deepEqual((await context.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" })).payload, { ok: true });
  return context;
}

test("PUT creates a link and stores only the secret's hash", async () => {
  const context = setup();
  const response = await context.call("PUT", putBody());
  assert.equal(response.statusCode, 204);
  const stored = context.record();
  assert.equal(stored.secretHash, sha(SECRET));
  assert.equal(stored.owner, "owner1");
  assert.equal(stored.starter, STARTER);
  assert.equal(stored.updatedAt, NOW);
  assert.deepEqual(stored.allow, { alerts: true, live: true });
  assert.equal(stored.favourites.folders[0].stops[0].walk, 5);
  assert.equal(stored.favourites.folders[0].stops[1].walk, undefined);
  assert.ok(!JSON.stringify(context.data.links.data).includes(SECRET));
});

test("PUT replaces allow and tokens but keeps rules, clients and counters", async () => {
  const context = await linked();
  await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30" });
  const before = context.record();
  context.clock.at += 60_000;
  const next = "ef".repeat(40);
  const response = await context.call("PUT", putBody({ alertToken: next, environment: "sandbox", allow: { alerts: false, live: true }, starter: null }));
  assert.equal(response.statusCode, 204);
  const stored = context.record();
  assert.equal(stored.alertToken, next);
  assert.equal(stored.environment, "sandbox");
  assert.deepEqual(stored.allow, { alerts: false, live: true });
  assert.equal(stored.starter, null);
  assert.equal(stored.updatedAt, NOW + 60_000);
  assert.deepEqual(stored.clients, before.clients);
  assert.deepEqual(stored.counters, before.counters);
  assert.deepEqual(stored.rules, before.rules);
  assert.equal(stored.secretHash, before.secretHash);
});

test("PUT on an existing link needs the secret", async () => {
  const context = await linked();
  assert.equal((await context.call("PUT", putBody({ secret: `other-${"y".repeat(40)}` }))).statusCode, 404);
  assert.equal(context.record().alertToken, TOKEN);
});

test("PUT validates the whole request", async () => {
  const stop = (extra = {}) => ({ code: "09037", name: "A", road: "B", services: ["14"], ...extra });
  const folder = (stops, name = "Home") => ({ name, stops });
  const cases = {
    "folders not a list": { favourites: { folders: "x" } },
    "favourites not an object": { favourites: "x" },
    "bad link": { link: "short" },
    "no device": { device: undefined },
    "short device": { device: "short" },
    "bad device": { device: "device with spaces!!" },
    "bad takeover": { takeover: "yes" },
    "short secret": { secret: "short" },
    "bad token": { alertToken: "xyz" },
    "bad environment": { environment: "beta" },
    "bad starter": { starter: "nope" },
    "no allow": { allow: { alerts: true } },
    "13 folders": { favourites: { folders: Array.from({ length: 13 }, (_, i) => folder([], `F${i}`)) } },
    "61 stops": { favourites: { folders: [folder(Array.from({ length: 31 }, () => stop())), folder(Array.from({ length: 30 }, () => stop()), "B"), folder([stop()], "C")] } },
    "41 services": { favourites: { folders: [folder([stop({ services: Array.from({ length: 41 }, (_, i) => `S${i}`) })])] } },
    "bad stop code": { favourites: { folders: [folder([stop({ code: "123" })])] } },
    "bad service": { favourites: { folders: [folder([stop({ services: ["TOOLONG"] })])] } },
    "long name": { favourites: { folders: [folder([stop({ name: "n".repeat(81) })])] } },
    "blank road": { favourites: { folders: [folder([stop({ road: "   " })])] } },
    "blank folder": { favourites: { folders: [folder([stop()], "  ")] } },
    "walk 31": { favourites: { folders: [folder([stop({ walk: 31 })])] } },
    "walk fraction": { favourites: { folders: [folder([stop({ walk: 2.5 })])] } },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const context = setup();
    assert.equal((await context.call("PUT", putBody(extra))).statusCode, 400, name);
    assert.deepEqual(context.data.links.data, {}, name);
  }
  const exact = setup();
  const limit = { favourites: { folders: [folder(Array.from({ length: 30 }, () => stop({ services: Array.from({ length: 40 }, (_, i) => `S${i}`), walk: 30, name: " trimmed " }))), folder(Array.from({ length: 30 }, () => stop()), "B")] } };
  assert.equal((await exact.call("PUT", putBody(limit))).statusCode, 204);
  assert.equal(exact.record().favourites.folders[0].stops[0].name, "trimmed");
});

test("PUT needs no favourites at all", async () => {
  for (const extra of [{ favourites: undefined }, { favourites: null }, { favourites: {} }, { favourites: { folders: [] } }, { favourites: { folders: [{ name: "Empty", stops: [] }] } }]) {
    const context = setup();
    assert.equal((await context.call("PUT", putBody(extra))).statusCode, 204, JSON.stringify(extra));
    await context.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
    assert.equal(context.record().favourites?.folders?.some((folder) => folder.stops?.length) ?? false, false);
    const listed = await context.tool("tool.list_favourites");
    assert.equal(listed.shared, false);
    assert.deepEqual(listed.folders.flatMap((folder) => folder.stops), []);
  }
});

test("PUT without Pro stores nothing for a new link", async () => {
  const context = setup();
  const response = await context.call("PUT", putBody({ transaction: "free" }));
  assert.equal(response.statusCode, 403);
  assert.equal(response.payload, "not pro");
  assert.deepEqual(context.data.links.data, {});
  assert.deepEqual(context.revokes, []);
});

test("losing Pro deletes the link and revokes it at the Worker", async () => {
  const context = await linked();
  const response = await context.call("PUT", putBody({ transaction: "free" }));
  assert.equal(response.statusCode, 403);
  assert.equal(context.record(), undefined);
  assert.deepEqual(context.revokes, [{ link: LINK }]);
});

test("losing Pro leaves a tombstone when the revoke fails", async () => {
  const context = await linked();
  context.state.revokeFails = true;
  assert.equal((await context.call("PUT", putBody({ transaction: "free" }))).statusCode, 403);
  assert.equal(context.record().revoking, true);
  assert.equal(context.record().secretHash, undefined);
});

test("a stranger cannot delete a link with a non-Pro PUT", async () => {
  const context = await linked();
  const response = await context.call("PUT", putBody({ secret: `other-${"y".repeat(40)}`, transaction: "free" }));
  assert.equal(response.statusCode, 404);
  assert.equal(context.record().alertToken, TOKEN);
  assert.deepEqual(context.revokes, []);
});

test("the emulator skips the Pro check", async () => {
  const data = { links: memoryRef({}), pairings: memoryRef({}), starters: memoryRef({}) };
  const handler = makeAILinkHandler({ links: () => data.links, pairings: () => data.pairings, starters: () => data.starters, proOwner: async () => { throw new Error("not called"); }, fetchStop: async () => [], makeAPNs: () => ({}), revoke: async () => {}, secret: () => AI, emulated: true, now: () => NOW, log: {} });
  const response = fakeResponse();
  await handler({ method: "PUT", body: putBody({ transaction: undefined }), headers: {} }, response);
  assert.equal(response.statusCode, 204);
  assert.equal(data.links.data[LINK].owner, null);
});

test("wrong secrets and unknown links get the same 404", async () => {
  const context = await linked();
  const wrong = `other-${"y".repeat(40)}`;
  const actions = [{ action: "pair" }, { action: "status" }, { action: "remove", grant: GRANT }, { action: "approve", request: REQUEST }, { action: "deny", request: REQUEST }];
  for (const action of actions) {
    const mismatch = await context.call("POST", { link: LINK, secret: wrong, ...action });
    const unknown = await context.call("POST", { link: `link-${"b".repeat(36)}`, secret: SECRET, ...action });
    assert.equal(mismatch.statusCode, 404);
    assert.equal(unknown.statusCode, 404);
    assert.equal(mismatch.payload, unknown.payload);
  }
  assert.equal((await context.call("DELETE", { link: LINK, secret: wrong })).statusCode, 404);
  assert.ok(context.record());
  assert.equal((await context.call("POST", { link: LINK, secret: "short", action: "status" })).statusCode, 400);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "bogus" })).statusCode, 400);
  assert.equal((await context.call("PATCH", {})).statusCode, 405);
});

test("links expire 90 days after the last PUT", async () => {
  const context = await linked();
  context.clock.at += 90 * 24 * 3600 * 1000 + 1;
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).statusCode, 404);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unlinked" });
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  assert.ok(!context.record().clients);
});

test("pair opens a 10 minute window with a hashed single-use code", async () => {
  const context = await linked();
  const first = await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  assert.equal(first.statusCode, 200);
  assert.match(first.payload.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
  assert.equal(first.payload.expires, NOW + 600_000);
  assert.ok(!JSON.stringify(context.data).includes(first.payload.code));
  assert.ok(!JSON.stringify(context.data).includes(first.payload.code.replace("-", "")));
  const second = await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  assert.notEqual(second.payload.code, first.payload.code);
  assert.equal(Object.keys(context.data.pairings.data).filter((key) => key.startsWith("code:")).length, 1);
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: first.payload.code })).payload, { error: "bad_code" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: second.payload.code })).payload, { link: LINK });
});

test("an older build can still pair first, then approve from any device", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  const approve = (request = REQUEST, extra = {}) => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request, ...extra });
  assert.equal((await approve()).statusCode, 409);
  await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  assert.equal((await approve(`other-${"z".repeat(20)}`)).statusCode, 404);
  assert.equal((await approve("bad")).statusCode, 400);
  assert.equal((await approve()).statusCode, 204);
  assert.equal(context.record().pairing, null);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "approved", link: LINK });
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "expired" });
});

test("approve works on its own for the owner device: no window, one approval, 10 minute request life", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", host: "claude.ai" });
  const approve = (request = REQUEST, extra = { device: DEVICE }) => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request, ...extra });
  assert.equal((await approve(REQUEST, {})).statusCode, 409);
  assert.deepEqual((await approve(REQUEST, { device: "other-device-abcdefgh" })).payload, { error: "other_device" });
  assert.equal((await approve("bad")).statusCode, 400);
  assert.equal((await approve(`other-${"z".repeat(20)}`)).statusCode, 404);
  assert.equal((await context.call("POST", { link: LINK, secret: `wrong-${"y".repeat(40)}`, action: "approve", request: REQUEST, device: DEVICE })).statusCode, 404);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "pending" });
  assert.equal((await approve()).statusCode, 204);
  assert.equal((await approve()).statusCode, 404);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "approved", link: LINK });
  assert.equal((await context.internal({ op: "pairing.redeem", request: REQUEST, code: "ABCD2345" })).payload.link, undefined);
});

test("an expired, denied or replayed request cannot be approved, and another link cannot take it", async () => {
  const context = await linked();
  const other = `link-${"b".repeat(36)}`;
  const otherSecret = `secret-${"z".repeat(40)}`;
  assert.equal((await context.call("PUT", putBody({ link: other, secret: otherSecret, device: "device-0002-abcdefgh" }))).statusCode, 204);
  const approve = (link, secret, device, request = REQUEST) => context.call("POST", { link, secret, action: "approve", request, device });
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  assert.equal((await approve(LINK, SECRET, DEVICE)).statusCode, 204);
  assert.equal((await approve(other, otherSecret, "device-0002-abcdefgh")).statusCode, 404);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "approved", link: LINK });

  const second = `second-${"r".repeat(20)}`;
  await context.internal({ op: "pairing.create", request: second, client: "Claude" });
  context.clock.at += 600_001;
  assert.equal((await approve(LINK, SECRET, DEVICE, second)).statusCode, 404);

  const third = `third-${"t".repeat(20)}`;
  await context.internal({ op: "pairing.create", request: third, client: "Claude" });
  await context.call("POST", { link: LINK, secret: SECRET, action: "deny", request: third });
  assert.equal((await approve(LINK, SECRET, DEVICE, third)).statusCode, 404);
});

test("a link can approve at most 10 requests an hour", async () => {
  const context = await linked();
  const id = (i) => `req-${String(i).padStart(2, "0")}-${"x".repeat(20)}`;
  for (let i = 0; i < 11; i += 1) await context.internal({ op: "pairing.create", request: id(i), client: "Claude" });
  const approve = (i) => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: id(i), device: DEVICE });
  for (let i = 0; i < 10; i += 1) assert.equal((await approve(i)).statusCode, 204, `approval ${i}`);
  assert.equal((await approve(10)).statusCode, 429);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: id(10) })).payload, { state: "pending" });
  context.clock.at += 3_600_000 - 1_000;
  assert.equal((await approve(10)).statusCode, 404);
  context.clock.at = NOW + 3_600_000;
  await context.internal({ op: "pairing.create", request: id(10), client: "Claude" });
  assert.equal((await approve(10)).statusCode, 204);
});

test("approve refuses an expired or already decided request", async () => {
  const context = await linked();
  await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  await context.call("POST", { link: LINK, secret: SECRET, action: "deny", request: REQUEST });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST })).statusCode, 404);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "denied" });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "deny", request: `unknown-${"q".repeat(20)}` })).statusCode, 204);
});

test("status lists clients, rules and the pairing flag", async () => {
  const context = await linked();
  await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["tue", "mon"], from: "07:00", to: "07:30" });
  await context.tool("tool.get_arrivals", { stop_code: "09037" });
  let status = (await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).payload;
  assert.deepEqual(status.clients, [{ grant: GRANT, name: "Claude", createdAt: NOW, lastUsedAt: NOW }]);
  assert.deepEqual(status.rules, [{ id: "rule1", stopCode: "09037", service: "14", days: ["mon", "tue"], from: "07:00", to: "07:30", walk: 5 }]);
  assert.equal(status.pairing, false);
  await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  status = (await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).payload;
  assert.equal(status.pairing, true);
});

test("remove revokes one client even when the Worker is down", async () => {
  const context = await linked();
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "remove", grant: GRANT })).statusCode, 204);
  assert.deepEqual(context.revokes, [{ link: LINK, grant: GRANT }]);
  assert.ok(!context.record().clients);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unlinked" });
  context.state.revokeFails = true;
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "remove", grant: GRANT })).statusCode, 204);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "remove", grant: "bad grant!" })).statusCode, 400);
});

test("DELETE removes everything and revokes all grants", async () => {
  const context = await linked();
  await context.call("POST", { link: LINK, secret: SECRET, action: "pair" });
  assert.equal((await context.call("DELETE", { link: LINK, secret: SECRET })).statusCode, 204);
  assert.deepEqual(context.revokes, [{ link: LINK }]);
  assert.equal(context.record(), undefined);
  assert.deepEqual(Object.keys(context.data.pairings.data), []);
});

test("DELETE keeps a tombstone when the revoke fails and the sweep clears it", async () => {
  const context = await linked();
  context.state.revokeFails = true;
  assert.equal((await context.call("DELETE", { link: LINK, secret: SECRET })).statusCode, 204);
  assert.equal(context.record().revoking, true);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unlinked" });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).statusCode, 404);
  const revoke = async (body) => { context.revokes.push(body); if (context.state.revokeFails) throw new Error("down"); };
  const run = () => sweep({ links: () => context.data.links, pairings: () => context.data.pairings, revoke, now: () => context.clock.at, log: { warn() {} } });
  assert.deepEqual(await run(), { pairings: 0, expired: 0, revoked: 0, pending: 1 });
  assert.ok(context.record());
  context.state.revokeFails = false;
  assert.deepEqual(await run(), { pairings: 0, expired: 0, revoked: 1, pending: 1 });
  assert.equal(context.record(), undefined);
});

test("the sweep drops old pairing entries, revokes and deletes stale links, and respects the cap", async () => {
  const context = await linked();
  const other = `link-${"b".repeat(36)}`;
  const stale = `link-${"c".repeat(36)}`;
  const day = 24 * 3600 * 1000;
  context.data.links.data[other] = { secretHash: "x", updatedAt: NOW - 89 * day, keepAt: NOW - 89 * day, clients: { g: { name: "A" } } };
  context.data.links.data[stale] = { secretHash: "y", updatedAt: NOW - 91 * day, keepAt: NOW - 91 * day };
  context.data.pairings.data["old-request-0123456789abc"] = { client: "A", createdAt: NOW - 16 * 60_000, state: "pending" };
  context.data.pairings.data["new-request-0123456789abc"] = { client: "A", createdAt: NOW - 14 * 60_000, state: "pending" };
  context.data.pairings.data["code:aaaa"] = { link: LINK, expires: NOW, createdAt: NOW - 20 * 60_000 };
  context.data.pairings.data["code:bbbb"] = { link: LINK, expires: NOW, createdAt: NOW - 60_000 };
  const revoked = [];
  const run = (extra = {}) => sweep({ links: () => context.data.links, pairings: () => context.data.pairings, revoke: async (body) => { revoked.push(body); if (extra.fail) throw new Error("down"); }, now: () => NOW, log: { warn() {} }, ...extra });
  assert.deepEqual(await run({ fail: true }), { pairings: 2, expired: 0, revoked: 0, pending: 0 });
  assert.equal(context.data.links.data[stale].revoking, true);
  assert.deepEqual(Object.keys(context.data.pairings.data).sort(), ["code:bbbb", "new-request-0123456789abc"]);
  assert.deepEqual(await run(), { pairings: 0, expired: 0, revoked: 1, pending: 1 });
  assert.equal(context.data.links.data[stale], undefined);
  assert.ok(context.data.links.data[LINK]);
  assert.ok(context.data.links.data[other]);
  assert.deepEqual(revoked.at(-1), { link: stale });
  context.data.links.data[other].updatedAt = context.data.links.data[other].keepAt = NOW - 91 * day;
  context.data.pairings.data["old-request-0123456789abc"] = { createdAt: 1 };
  context.data.pairings.data["old-request-0123456789abd"] = { createdAt: 2 };
  assert.deepEqual(await run({ cap: 1 }), { pairings: 1, expired: 1, revoked: 0, pending: 0 });
  assert.equal(context.data.links.data[other], undefined);
  assert.equal(Object.keys(context.data.pairings.data).filter((key) => key.startsWith("old-")).length, 1);
});

test("a PUT onto a tombstone retries the revoke first", async () => {
  const context = await linked();
  context.state.revokeFails = true;
  await context.call("DELETE", { link: LINK, secret: SECRET });
  assert.equal((await context.call("PUT", putBody())).statusCode, 503);
  assert.equal(context.record().revoking, true);
  context.state.revokeFails = false;
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  assert.equal(context.record().secretHash, sha(SECRET));
  assert.equal(context.record().revoking, undefined);
});

test("internal calls need a good, fresh signature", async () => {
  const context = await linked();
  const body = { op: "tool.find_stops", query: "orchard", link: LINK, grant: GRANT };
  const raw = Buffer.from(JSON.stringify(body));
  assert.equal((await context.internal(body)).statusCode, 200);
  assert.equal((await context.internal(body, { header: "" })).statusCode, 401);
  assert.equal((await context.internal(body, { header: "garbage" })).statusCode, 401);
  assert.equal((await context.internal(body, { key: `wrong-${"z".repeat(40)}` })).statusCode, 401);
  assert.equal((await context.internal(body, { at: NOW - 61_000, header: signature(AI, raw, NOW - 61_000) })).statusCode, 401);
  assert.equal((await context.internal(body, { header: signature(AI, raw, NOW + 61_000) })).statusCode, 401);
  assert.equal((await context.internal(body, { header: signature(AI, raw, NOW - 59_000) })).statusCode, 200);
  assert.equal((await context.internal(body, { header: signature(AI, Buffer.from("{}"), NOW) })).statusCode, 401);
  assert.equal((await context.internal(body, { method: "GET" })).statusCode, 405);
  for (const op of ["nope", "constructor", "__proto__", "toString", 5, null]) assert.equal((await context.internal({ op })).statusCode, 400, String(op));
});

test("with no usable secret every internal call is refused", async () => {
  for (const aiSecret of ["", "short-secret", null]) {
    const context = setup({ aiSecret });
    const body = { op: "pairing.create", request: REQUEST, client: "Claude" };
    const raw = Buffer.from(JSON.stringify(body));
    const keys = [AI, aiSecret ?? "", "short-secret"];
    for (const key of keys) {
      assert.equal((await context.internal(body, { header: signature(key, raw, NOW) })).statusCode, 401);
    }
    assert.deepEqual(context.data.pairings.data, {});
  }
});

test("pairing.create stores a pending request that expires after 10 minutes", async () => {
  const context = setup();
  assert.deepEqual((await context.internal({ op: "pairing.create", request: REQUEST, client: `  <b>Claude</b>   Desk-top.app ${"c".repeat(60)}\n`, host: "claude.ai" })).payload, { ok: true });
  assert.equal(context.data.pairings.data[REQUEST].client, "bClaudeb Desk-top.app ccccccc".slice(0, 24).trim());
  assert.equal(context.data.pairings.data[REQUEST].host, "claude.ai");
  assert.equal(context.data.pairings.data[REQUEST].state, "pending");
  assert.deepEqual((await context.internal({ op: "pairing.create", request: "bad", client: "x" })).payload, { error: "bad_request" });
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "pending" });
  context.clock.at += 600_000;
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "expired" });
  assert.equal(context.data.pairings.data[REQUEST], undefined);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: `unknown-${"u".repeat(20)}` })).payload, { state: "expired" });
});

test("pairing.create does not reset a live request", async () => {
  const context = setup();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "First" });
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Second" });
  assert.equal(context.data.pairings.data[REQUEST].client, "First");
});

test("redeem returns the link once and consumes the code and the request", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  const lower = code.toLowerCase().replace("-", " ");
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: lower })).payload, { link: LINK });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code })).payload, { error: "expired" });
  const other = `other-request-${"o".repeat(10)}`;
  await context.internal({ op: "pairing.create", request: other, client: "Again" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: other, code })).payload, { error: "expired" });
  assert.equal(context.record().pairing, null);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "expired" });
  assert.deepEqual((await context.internal({ op: "grant.created", link: LINK, grant: "grant-0002-abcdef", client: "Claude" })).payload, { ok: true });
  assert.equal(context.record().pairing, null);
});

test("five wrong codes lock the request, even for the right code", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: "AAAA-AAAA" })).payload, { error: "bad_code" });
  }
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: "AAAA-AAAA" })).payload, { error: "locked" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code })).payload, { error: "locked" });
  const fresh = `fresh-request-${"f".repeat(10)}`;
  await context.internal({ op: "pairing.create", request: fresh, client: "Claude" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: fresh, code })).payload, { link: LINK });
});

test("redeem fails once the window closed", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  context.clock.at += 300_000;
  await context.internal({ op: "pairing.create", request: `late-request-${"l".repeat(10)}`, client: "Late" });
  context.clock.at += 300_001;
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: `late-request-${"l".repeat(10)}`, code })).payload, { error: "expired" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code })).payload, { error: "expired" });
});

test("a malformed code does not use up a try", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  for (let i = 0; i < 8; i += 1) assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code: "!!!" })).payload, { error: "bad_code" });
  assert.equal(context.data.pairings.data[REQUEST].tries, 0);
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code })).payload, { link: LINK });
  assert.equal(context.data.pairings.data["limit:redeem"], undefined);
});

test("approving a request closes the window for everything else", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  const second = `second-request-${"s".repeat(10)}`;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  await context.internal({ op: "pairing.create", request: second, client: "Other" });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST })).statusCode, 204);
  assert.equal(context.record().pairing, null);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: second })).statusCode, 409);
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: second, code })).payload, { error: "expired" });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).payload.pairing, false);
});

test("redeeming a code closes the window for approvals", async () => {
  const context = await linked();
  const { code } = (await context.call("POST", { link: LINK, secret: SECRET, action: "pair" })).payload;
  const second = `second-request-${"s".repeat(10)}`;
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  await context.internal({ op: "pairing.create", request: second, client: "Other" });
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: REQUEST, code })).payload, { link: LINK });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: second })).statusCode, 409);
  assert.deepEqual((await context.internal({ op: "pairing.redeem", request: second, code })).payload, { error: "expired" });
});

test("the request action describes a pending request without needing a window", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Cl<au>de", host: "Claude.ai" });
  context.clock.at += 42_900;
  assert.deepEqual((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: REQUEST })).payload, { client: "Claude", host: null, age: 42 });
  await context.internal({ op: "pairing.create", request: `host-request-${"h".repeat(10)}`, client: "!!!", host: "chat.example-ai.com" });
  assert.deepEqual((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: `host-request-${"h".repeat(10)}` })).payload, { client: "Your AI", host: "chat.example-ai.com", age: 0 });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: `none-request-${"n".repeat(10)}` })).statusCode, 404);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: "bad" })).statusCode, 400);
  assert.equal((await context.call("POST", { link: LINK, secret: `other-${"y".repeat(40)}`, action: "request", request: REQUEST })).statusCode, 404);
  await context.call("POST", { link: LINK, secret: SECRET, action: "deny", request: REQUEST });
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: REQUEST })).statusCode, 404);
  context.clock.at += 600_000;
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: `host-request-${"h".repeat(10)}` })).statusCode, 404);
});

test("signatures carry a direction label", async () => {
  const context = await linked();
  const body = { op: "tool.find_stops", query: "orchard", link: LINK, grant: GRANT };
  const raw = Buffer.from(JSON.stringify(body));
  assert.notEqual(signature(AI, raw, NOW, "w2f"), signature(AI, raw, NOW, "f2w"));
  assert.equal(signature(AI, raw, NOW), signature(AI, raw, NOW, "w2f"));
  assert.equal((await context.internal(body, { header: signature(AI, raw, NOW, "f2w") })).statusCode, 401);
  assert.equal((await context.internal(body, { header: signature(AI, raw, NOW, "w2f") })).statusCode, 200);
});

test("grant.created records the client and grant.removed forgets it", async () => {
  const context = await linked();
  assert.deepEqual(context.record().clients[GRANT], { name: "Claude", createdAt: NOW, lastUsedAt: null });
  assert.deepEqual((await context.internal({ op: "grant.created", link: `link-${"z".repeat(36)}`, grant: GRANT, client: "x" })).payload, { error: "unlinked" });
  assert.deepEqual((await context.internal({ op: "grant.removed", link: LINK, grant: GRANT })).payload, { ok: true });
  assert.ok(!context.record().clients);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unlinked" });
});

test("tools answer unlinked for unknown links, unknown grants and bad ids", async () => {
  const context = await linked();
  assert.deepEqual((await context.internal({ op: "tool.list_favourites", link: `link-${"z".repeat(36)}`, grant: GRANT })).payload, { error: "unlinked" });
  assert.deepEqual((await context.internal({ op: "tool.list_favourites", link: LINK, grant: "grant-9999-abcdef" })).payload, { error: "unlinked" });
  assert.deepEqual((await context.internal({ op: "tool.list_favourites", link: "bad", grant: GRANT })).payload, { error: "unlinked" });
});

test("list_favourites returns the shared folders", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.list_favourites"), {
    shared: true,
    folders: [
      { name: "Home", stops: [{ stop_code: "09037", stop_name: "Orchard Stn", road: "Orchard Blvd", services: ["14", "174"], walk_minutes: 5 }, { stop_code: "83139", stop_name: "Bedok Int", road: "Bedok Rd", services: ["8"], walk_minutes: null }] },
      { name: "Work", stops: [{ stop_code: "01012", stop_name: "Hotel Grand", road: "Victoria St", services: ["7"], walk_minutes: null }] },
    ],
  });
});

test("get_arrivals reports minutes, ETAs, load and type for the stop's services", async () => {
  const context = await linked();
  const result = await context.tool("tool.get_arrivals", { stop_code: "09037" });
  assert.equal(result.stop_code, "09037");
  assert.equal(result.stop_name, "Orchard Stn");
  assert.equal(result.fetched_at, NOW);
  assert.equal(result.road, "Orchard Blvd");
  assert.deepEqual(result.services.map((service) => service.service), ["14", "99", "174"]);
  assert.deepEqual(result.services[0].buses, [
    { minutes: 3, eta: NOW + 200_000, load: "seats", type: "double" },
    { minutes: 8, eta: NOW + 500_000, load: "standing", type: "single" },
    { minutes: 15, eta: NOW + 900_000, load: "full", type: "bendy" },
  ]);
  assert.deepEqual(result.services[2].buses, [{ minutes: 1, eta: NOW + 70_000, load: "seats", type: "double" }]);
  const filtered = await context.tool("tool.get_arrivals", { stop_code: "09037", services: ["174", "14"] });
  assert.deepEqual(filtered.services.map((service) => service.service), ["174", "14"]);
});

test("get_arrivals lists a shared service with no bus as empty", async () => {
  const context = await linked();
  const result = await context.tool("tool.get_arrivals", { stop_code: "83139" });
  assert.deepEqual(result.services, [{ service: "8", buses: [] }]);
});

test("get_arrivals refuses unknown stops and services and bad input", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "11111" }), { error: "unknown_stop" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037", services: ["8"] }), { error: "unknown_service" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "9037" }), { error: "invalid", field: "stop_code" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037", services: "14" }), { error: "invalid", field: "services" });
  assert.deepEqual(context.fetches, ["09037"]);
});

test("any stop works with nothing shared, and the names come from the catalogue", async () => {
  const context = setup();
  await context.call("PUT", putBody({ favourites: undefined }));
  await context.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
  const result = await context.tool("tool.get_arrivals", { stop_code: "01012", services: ["7"] });
  assert.equal(result.stop_name, "Hotel Grand");
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: true, minutes: 3, next_minutes: [8, 15] });
  assert.deepEqual(context.pushes[0].payload.aps.alert["loc-args"], ["8", "Orchard Stn"]);
});

test("an unknown stop or service is refused before any LTA read, and an unlinked grant stays unlinked", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "11111", service: "14" }), { sent: false, reason: "unknown_stop" });
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "83139", service: "7" }), { sent: false, reason: "unknown_service" });
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "11111", service: "14" }), { error: "unknown_stop" });
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "09037", service: "7" }), { error: "unknown_service" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "11111", grant: "nobody" }), UNLINKED_REPLY);
  assert.deepEqual(context.fetches, []);
  assert.deepEqual(context.pushes, []);
  assert.deepEqual(Object.keys(context.record().counters), ["reads"]);
  assert.equal(context.record().counters.reads.n, 4);
});

test("arrivals, alerts, live starts and rules fall back to the live board when the catalogue cannot load", async () => {
  const context = await linked();
  context.state.catalogue = null;
  const arrivals = await context.tool("tool.get_arrivals", { stop_code: "09037" });
  assert.deepEqual([arrivals.stop_name, arrivals.road, arrivals.services.map((service) => service.service)], ["09037", "", ["14", "174", "99"]]);
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037", services: ["8"] }), { error: "unknown_service" });
  const real = context.state.services;
  context.state.services = () => [];
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "11111" }), { error: "unknown_stop" });
  context.state.services = real;
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: true, minutes: 3, next_minutes: [8, 15] });
  assert.deepEqual(context.pushes[0].payload.aps.alert["loc-args"], ["8", "09037"]);
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "8" }), { sent: false, reason: "unknown_service" });
  context.clock.at += 20_000;
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" }), { state: "started" });
  assert.equal((await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" })).id, "rule1");
  assert.equal(context.record().rules.rule1.name, "09037");
  context.clock.at += 25_000;
  context.state.lta = "down";
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037" }), { error: "unavailable" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037", grant: "nobody-nobody-1234" }), { error: "unlinked" });
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unavailable" });
  assert.deepEqual(await context.tool("tool.plan_trip", { from: { stop_code: "09037" }, to: { stop_code: "22222" } }), { error: "unavailable" });
});

test("find_stops matches codes, words and distance, and validates its input", async () => {
  const context = await linked();
  const find = (extra) => context.tool("tool.find_stops", extra);
  assert.deepEqual((await find({ query: "090" })).stops.map((stop) => stop.code), ["09037"]);
  assert.deepEqual(await find({ query: "09037" }), { stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14", "99", "174"] }] });
  assert.deepEqual((await find({ query: "orch" })).stops.map((stop) => stop.code), ["09037", "22222"]);
  assert.deepEqual((await find({ query: "ORCHARD blvd" })).stops.map((stop) => stop.code), ["09037"]);
  assert.deepEqual((await find({ query: "victoria", limit: 1 })).stops.length, 1);
  assert.deepEqual((await find({ query: "grand pac" })).stops, []);
  const near = (await find({ near: { lat: 1.3041, lon: 103.8321 }, limit: 3 })).stops;
  assert.deepEqual(near.map((stop) => stop.code), ["22222", "09037", "01012"]);
  assert.ok(near[0].distance_m <= 2 && near[1].distance_m > near[0].distance_m && near[2].distance_m > near[1].distance_m);
  const both = (await find({ query: "victoria", near: { lat: 1.2977, lon: 103.8532 } })).stops;
  assert.deepEqual(both.map((stop) => stop.code), ["01013", "01012"]);
  assert.deepEqual(await find({}), { error: "invalid", field: "query" });
  assert.deepEqual(await find({ query: "!!" }), { error: "invalid", field: "query" });
  assert.deepEqual(await find({ query: "x".repeat(61) }), { error: "invalid", field: "query" });
  assert.deepEqual(await find({ query: "a", limit: 11 }), { error: "invalid", field: "limit" });
  assert.deepEqual(await find({ query: "a", limit: 0 }), { error: "invalid", field: "limit" });
  assert.deepEqual(await find({ near: { lat: 40, lon: 103.8 } }), { error: "invalid", field: "near" });
  assert.deepEqual(await find({ near: { lat: "1.3", lon: 103.8 } }), { error: "invalid", field: "near" });
  assert.equal((await find({ query: "orchard" })).stops.length, 2);
});

test("find_stops charges the reads budget and stores nothing it was given", async () => {
  const context = await linked();
  for (let i = 0; i < 59; i += 1) assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops, `find ${i}`);
  assert.ok((await context.tool("tool.find_stops", { near: { lat: 1.30123, lon: 103.83456 } })).stops);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "rate_limited" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037" }), { error: "rate_limited" });
  assert.ok(!JSON.stringify(context.data.links.data).includes("103.83456"));
  assert.ok(!JSON.stringify(context.data.links.data).includes("1.30123"));
});

test("get_arrivals reads LTA through a 20 second per-stop cache", async () => {
  const context = await linked();
  await context.tool("tool.get_arrivals", { stop_code: "09037" });
  context.clock.at += 19_000;
  const cached = await context.tool("tool.get_arrivals", { stop_code: "09037" });
  assert.equal(cached.fetched_at, NOW);
  assert.equal(cached.services[0].buses[0].minutes, 3);
  await context.tool("tool.get_arrivals", { stop_code: "83139" });
  assert.deepEqual(context.fetches, ["09037", "83139"]);
  context.clock.at += 2_000;
  const fresh = await context.tool("tool.get_arrivals", { stop_code: "09037" });
  assert.equal(fresh.fetched_at, NOW + 21_000);
  assert.deepEqual(context.fetches, ["09037", "83139", "09037"]);
});

test("an LTA failure is unavailable and is retried next time", async () => {
  const context = await linked();
  context.state.lta = "down";
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037" }), { error: "unavailable" });
  context.state.lta = "ok";
  assert.equal((await context.tool("tool.get_arrivals", { stop_code: "09037" })).stop_code, "09037");
});

test("reads are limited to 60 an hour per link", async () => {
  const context = await linked();
  for (let i = 0; i < 60; i += 1) assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops, `call ${i}`);
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "rate_limited" });
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037" }), { error: "rate_limited" });
  assert.deepEqual(await context.tool("tool.list_leave_reminders"), { error: "rate_limited" });
  context.clock.at += 3_600_000;
  assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops);
});

test("send_leave_alert pushes loc-keys only, with the next buses", async () => {
  const context = await linked();
  const result = await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  assert.deepEqual(result, { sent: true, minutes: 3, next_minutes: [8, 15] });
  assert.equal(context.pushes.length, 1);
  const [push] = context.pushes;
  const digest = sha(LINK).slice(0, 16);
  assert.equal(push.token, TOKEN);
  assert.equal(push.environment, "production");
  assert.equal(push.pushType, "alert");
  assert.equal(push.priority, 10);
  assert.deepEqual(push.headers, { "apns-expiration": String(Math.floor(NOW / 1000) + 300), "apns-collapse-id": `ai-${digest}` });
  assert.deepEqual(push.payload, {
    aps: {
      alert: {
        "title-loc-key": "AILeaveTitle",
        "title-loc-args": ["14", "3"],
        "loc-key": "AILeaveBodyNext",
        "loc-args": ["8", "Orchard Stn"],
        "subtitle-loc-key": "AILeaveVia",
        "subtitle-loc-args": ["Claude"],
      },
      sound: "default",
      category: "BUS_ARRIVING",
      "thread-id": `ai-${digest}`,
      "interruption-level": "active",
      "content-available": 1,
    },
    arrival: { service: "14", stopCode: "09037", eta: Math.round((NOW + 200_000) / 1000), ai: true },
  });
  assert.ok(!JSON.stringify(push.payload).includes("text"));
});

test("send_leave_alert uses the plain body for the last bus and the walk body when given", async () => {
  const context = await linked();
  const last = await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "174" });
  assert.deepEqual(last, { sent: true, minutes: 1, next_minutes: [] });
  assert.equal(context.pushes[0].payload.aps.alert["loc-key"], "AILeaveBody");
  assert.deepEqual(context.pushes[0].payload.aps.alert["loc-args"], ["Orchard Stn"]);
  context.clock.at += 300_000;
  await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14", walk_minutes: 6 });
  assert.equal(context.pushes[1].payload.aps.alert["loc-key"], "AILeaveBodyWalk");
  assert.deepEqual(context.pushes[1].payload.aps.alert["loc-args"], ["6", "Orchard Stn"]);
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14", walk_minutes: 99 }), { error: "invalid", field: "walk_minutes" });
});

test("leavePush leaves the subtitle out without a client name", () => {
  const { payload } = leavePush({ link: LINK, service: "14", stopCode: "09037", stopName: "Orchard Stn", minutes: 2, walk: 4, eta: NOW, now: NOW });
  assert.equal(payload.aps.alert["subtitle-loc-key"], undefined);
  assert.equal(payload.aps.alert["loc-key"], "AILeaveBodyWalk");
});

test("send_leave_alert reports no_bus without using quota, and unknown stops", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "83139", service: "8" }), { sent: false, reason: "no_bus" });
  assert.equal(context.record().counters?.alert, undefined);
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "8" }), { sent: false, reason: "unknown_service" });
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "11111", service: "14" }), { sent: false, reason: "unknown_stop" });
  assert.deepEqual(context.pushes, []);
  assert.deepEqual((await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" })).sent, true);
});

test("send_leave_alert reports unavailable when LTA is down", async () => {
  const context = await linked();
  context.state.lta = "down";
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "unavailable" });
  assert.deepEqual(context.pushes, []);
});

test("send_leave_alert respects allow.alerts", async () => {
  const context = await linked();
  await context.call("PUT", putBody({ allow: { alerts: false, live: true } }));
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "alerts_off" });
  assert.deepEqual(context.pushes, []);
  assert.deepEqual(await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30" }), { error: "alerts_off" });
});

test("a dead alert token is cleared and answers alerts_off", async () => {
  const context = await linked();
  context.state.push = { status: 410, reason: "Unregistered" };
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "alerts_off" });
  assert.equal(context.record().alertToken, null);
  assert.equal(context.record().counters.alert, null);
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "alerts_off" });
  assert.equal(context.pushes.length, 1);
});

test("another push failure is unavailable and gives the slot back", async () => {
  const context = await linked();
  context.state.push = { status: 500, reason: "InternalServerError" };
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "unavailable" });
  assert.equal(context.record().alertToken, TOKEN);
  context.state.push = { status: 200, reason: null };
  assert.equal((await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" })).sent, true);
});

test("send_leave_alert allows one every 5 minutes and 8 a day", async () => {
  const context = await linked();
  const send = () => context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  assert.equal((await send()).sent, true);
  context.clock.at += 299_000;
  assert.deepEqual(await send(), { sent: false, reason: "rate_limited" });
  for (let i = 0; i < 7; i += 1) {
    context.clock.at += 300_000;
    assert.equal((await send()).sent, true, `send ${i + 2}`);
  }
  context.clock.at += 300_000;
  assert.deepEqual(await send(), { sent: false, reason: "rate_limited" });
  assert.equal(context.pushes.length, 8);
  context.clock.at = Date.parse("2026-12-13T00:00:30+08:00");
  assert.equal((await send()).sent, true);
});

test("start_live_activity starts through the stored starter with the favourite's names", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" }), { state: "started" });
  const [push] = context.pushes;
  assert.equal(push.token, PUSH_TOKEN);
  assert.equal(push.priority, 10);
  assert.equal(push.payload.aps.event, "start");
  assert.deepEqual(push.payload.aps.attributes, { service: "14", stopCode: "09037", stopName: "Orchard Stn", road: "Orchard Blvd", remote: true });
  assert.equal(context.data.starters.data[STARTER].lastStartAt, NOW);
  assert.equal(context.record().counters.live.n, 1);
});

test("start_live_activity maps the other outcomes", async () => {
  const context = await linked();
  const start = (service = "14") => context.tool("tool.start_live_activity", { stop_code: "09037", service });
  assert.deepEqual(await start(), { state: "started" });
  assert.deepEqual(await start(), { state: "rate_limited" });
  context.clock.at += 20_000;
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "83139", service: "8" }), { state: "no_bus" });
  context.clock.at += 20_000;
  context.state.push = { status: 500, reason: "x" };
  assert.deepEqual(await start(), { state: "unavailable" });
  context.state.push = { status: 200, reason: null };
  context.clock.at += 20_000;
  context.state.lta = "down";
  assert.deepEqual(await start(), { state: "unavailable" });
  assert.equal(context.record().counters.live.n, 1);
  context.state.lta = "ok";
  context.state.push = { status: 410, reason: "Unregistered" };
  context.clock.at += 20_000;
  assert.deepEqual(await start(), { state: "off" });
  assert.equal(context.data.starters.data[STARTER], undefined);
  assert.equal(context.record().counters.live.n, 1);
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "09037", service: "8" }), { error: "unknown_service" });
});

test("start_live_activity is off without allow.live, a starter or its record", async () => {
  const context = await linked();
  const start = () => context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" });
  await context.call("PUT", putBody({ allow: { alerts: true, live: false } }));
  assert.deepEqual(await start(), { state: "off" });
  await context.call("PUT", putBody({ starter: null }));
  assert.deepEqual(await start(), { state: "off" });
  await context.call("PUT", putBody());
  await context.data.starters.child(STARTER).remove();
  assert.deepEqual(await start(), { state: "off" });
  await context.data.starters.child(STARTER).set({ token: PUSH_TOKEN, environment: "production", owner: "someone-else", updatedAt: NOW });
  assert.deepEqual(await start(), { state: "off" });
  await context.data.starters.child(STARTER).set({ token: PUSH_TOKEN, environment: "production", owner: "owner1", updatedAt: NOW - 46 * 24 * 3600 * 1000 });
  assert.deepEqual(await start(), { state: "off" });
  assert.deepEqual(context.pushes, []);
  assert.equal(context.record().counters?.live ?? null, null);
});

test("start_live_activity is limited to 6 a day", async () => {
  const context = await linked();
  const start = () => context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" });
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual(await start(), { state: "started" }, `start ${i + 1}`);
    context.clock.at += 20_000;
  }
  assert.deepEqual(await start(), { state: "rate_limited" });
  assert.equal(context.pushes.length, 6);
  context.clock.at = Date.parse("2026-12-13T00:00:30+08:00");
  assert.deepEqual(await start(), { state: "started" });
});

test("set_leave_reminder validates and summarises, list and delete follow", async () => {
  const context = await linked();
  const set = (extra = {}) => context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon", "tue", "wed", "thu", "fri"], from: "07:30", to: "08:15", ...extra });
  const made = await set();
  assert.deepEqual(made, { id: "rule1", summary: "Bus 14 at Orchard Stn, weekdays 07:30-08:15, 5 min walk" });
  assert.deepEqual((await set({ service: "174", days: ["sun", "sat"], from: "09:00", to: "09:10", walk_minutes: 12 })).summary, "Bus 174 at Orchard Stn, weekends 09:00-09:10, 12 min walk");
  assert.deepEqual(await context.tool("tool.list_leave_reminders"), {
    reminders: [
      { id: "rule1", stop_code: "09037", stop_name: "Orchard Stn", service: "14", days: ["mon", "tue", "wed", "thu", "fri"], from: "07:30", to: "08:15", walk_minutes: 5 },
      { id: "rule2", stop_code: "09037", stop_name: "Orchard Stn", service: "174", days: ["sat", "sun"], from: "09:00", to: "09:10", walk_minutes: 12 },
    ],
  });
  assert.deepEqual(await context.tool("tool.delete_leave_reminder", { id: "rule1" }), { deleted: true });
  assert.deepEqual(await context.tool("tool.delete_leave_reminder", { id: "rule1" }), { deleted: false });
  assert.equal((await context.tool("tool.list_leave_reminders")).reminders.length, 1);
});

test("set_leave_reminder rejects bad rules", async () => {
  const context = await linked();
  const set = (extra) => context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00", ...extra });
  assert.deepEqual(await set({ days: [] }), { error: "invalid", field: "days" });
  assert.deepEqual(await set({ days: ["monday"] }), { error: "invalid", field: "days" });
  assert.deepEqual(await set({ days: "mon" }), { error: "invalid", field: "days" });
  assert.deepEqual(await set({ from: "7:30" }), { error: "invalid", field: "time" });
  assert.deepEqual(await set({ to: "24:00" }), { error: "invalid", field: "time" });
  assert.deepEqual(await set({ from: "08:00", to: "07:30" }), { error: "invalid", field: "time" });
  assert.deepEqual(await set({ from: "08:00", to: "08:00" }), { error: "invalid", field: "time" });
  assert.deepEqual(await set({ from: "07:00", to: "08:01" }), { error: "invalid", field: "time" });
  assert.deepEqual(await set({ walk_minutes: 31 }), { error: "invalid", field: "walk_minutes" });
  assert.deepEqual(await set({ service: "8" }), { error: "unknown_service" });
  assert.deepEqual(await set({ stop_code: "11111" }), { error: "unknown_stop" });
  assert.equal((await set({ from: "07:00", to: "08:00" })).id, "rule1");
  assert.equal(context.record().rules.rule1.walk, 5);
});

test("a link holds at most 5 leave rules", async () => {
  const context = await linked();
  const set = (service) => context.tool("tool.set_leave_reminder", { stop_code: "09037", service, days: ["mon"], from: "07:30", to: "08:00" });
  assert.ok((await set("14")).id);
  assert.ok((await set("14")).id);
  assert.ok((await set("174")).id);
  assert.ok((await set("174")).id);
  assert.ok((await set("174")).id);
  assert.deepEqual(await set("174"), { error: "too_many" });
  await context.tool("tool.delete_leave_reminder", { id: "rule1" });
  assert.ok((await set("174")).id);
});

test("rule edits are limited to 20 a day", async () => {
  const context = await linked();
  for (let i = 0; i < 10; i += 1) {
    assert.ok((await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" })).id, `set ${i}`);
    assert.deepEqual((await context.tool("tool.delete_leave_reminder", { id: `rule${i + 1}` })).deleted, true, `delete ${i}`);
  }
  assert.deepEqual(await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" }), { error: "rate_limited" });
  assert.deepEqual(await context.tool("tool.delete_leave_reminder", { id: "rule1" }), { error: "rate_limited" });
  assert.deepEqual((await context.tool("tool.list_leave_reminders")).reminders, []);
  context.clock.at += 24 * 3_600_000;
  assert.ok((await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" })).id);
});

test("replacing or emptying the favourites keeps the rules", async () => {
  const context = await linked();
  const set = (stop_code, service) => context.tool("tool.set_leave_reminder", { stop_code, service, days: ["mon"], from: "07:30", to: "08:00", walk_minutes: 4 });
  await set("09037", "14");
  await set("09037", "174");
  await set("83139", "8");
  const narrowed = { folders: [{ name: "Home", stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14"] }] }] };
  await context.call("PUT", putBody({ favourites: narrowed }));
  assert.deepEqual(Object.keys(context.record().rules), ["rule1", "rule2", "rule3"]);
  await context.call("PUT", putBody({ favourites: undefined }));
  assert.deepEqual(Object.keys(context.record().rules), ["rule1", "rule2", "rule3"]);
  assert.deepEqual(Object.keys(context.data.rules.data), ["rule1", "rule2", "rule3"]);
  assert.equal((await context.tool("tool.list_leave_reminders")).reminders.length, 3);
});

test("makeRevoke signs the body the Worker receives", async () => {
  const calls = [];
  const revoke = makeRevoke({
    url: () => "https://worker.example/",
    secret: () => AI,
    now: () => NOW,
    fetcher: async (url, options) => { calls.push({ url, options }); return { ok: true }; },
  });
  await revoke({ link: LINK, grant: GRANT });
  assert.equal(calls[0].url, "https://worker.example/internal/revoke");
  assert.equal(calls[0].options.body, JSON.stringify({ link: LINK, grant: GRANT }));
  assert.equal(calls[0].options.headers["x-ai-signature"], signature(AI, calls[0].options.body, NOW, "f2w"));
  assert.notEqual(calls[0].options.headers["x-ai-signature"], signature(AI, calls[0].options.body, NOW));
  const failing = makeRevoke({ url: () => "https://worker.example", secret: () => AI, fetcher: async () => ({ ok: false, status: 500 }) });
  await assert.rejects(failing({ link: LINK }), /revoke 500/);
  await assert.rejects(makeRevoke({ url: () => "https://worker.example", secret: () => AI, fetcher: async () => { throw new TypeError("Failed to parse URL from https://worker.example"); } })({ link: LINK }), /^Error: revoke unreachable$/);
  await assert.rejects(makeRevoke({ url: () => "", secret: () => AI, fetcher: async () => ({ ok: true }) })({ link: LINK }));
  await assert.rejects(makeRevoke({ url: () => "https://worker.example", secret: () => "short", fetcher: async () => ({ ok: true }) })({ link: LINK }));
});

test("logs carry no tokens, links, secrets or codes", async () => {
  const lines = [];
  const log = { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) };
  const context = setup();
  const handler = makeAILinkHandler({
    links: () => context.data.links,
    pairings: () => context.data.pairings,
    starters: () => context.data.starters,
    proOwner: async () => "owner1",
    fetchStop: async (code) => { throw new Error(`LTA 503 for ${code}`); },
    makeAPNs: () => ({ send: async () => ({ status: 410, reason: "Unregistered" }), close() {} }),
    revoke: async () => { throw new Error("revoke 500"); },
    secret: () => AI,
    now: () => NOW,
    log,
  });
  const run = async (method, body) => handler({ method, body, headers: {} }, fakeResponse());
  await run("PUT", putBody());
  await run("DELETE", { link: LINK, secret: SECRET });
  const raw = Buffer.from(JSON.stringify({ op: "tool.get_arrivals", link: LINK, grant: GRANT, stop_code: "09037" }));
  await handler({ method: "POST", rawBody: raw, headers: { "x-ai-signature": signature(AI, raw, NOW) } }, fakeResponse());
  const joined = lines.join("\n");
  for (const secretValue of [LINK, SECRET, AI, TOKEN, GRANT, "09037", "Orchard"]) assert.ok(!joined.includes(secretValue), secretValue);
});

test("send_leave_alert checks its gap and daily count before reading LTA", async () => {
  const context = await linked();
  await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  context.clock.at += 30_000;
  const before = context.fetches.length;
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "83139", service: "8" }), { sent: false, reason: "rate_limited" });
  assert.equal(context.fetches.length, before);
  assert.equal(context.record().counters.reads.n, 2);
});

test("every LTA read made for a tool charges the reads budget", async () => {
  const context = await linked();
  await context.tool("tool.get_arrivals", { stop_code: "09037" });
  await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  await context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" });
  assert.equal(context.record().counters.reads.n, 3);
  context.data.links.data[LINK].counters.reads.n = 60;
  context.clock.at += 20_000;
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "rate_limited" });
  assert.deepEqual(await context.tool("tool.start_live_activity", { stop_code: "09037", service: "14" }), { state: "rate_limited" });
  assert.equal(context.pushes.length, 2);
});

test("start_live_activity allows 12 no-bus tries an hour", async () => {
  const context = await linked();
  const start = (stop_code = "83139", service = "8") => context.tool("tool.start_live_activity", { stop_code, service });
  for (let i = 0; i < 12; i += 1) assert.deepEqual(await start(), { state: "no_bus" }, `try ${i + 1}`);
  assert.equal(context.record().counters.live?.n ?? 0, 0);
  assert.deepEqual(await start(), { state: "rate_limited" });
  assert.deepEqual(await start("09037", "14"), { state: "rate_limited" });
  assert.deepEqual(context.pushes, []);
  context.clock.at += 3_600_000;
  assert.deepEqual(await start("09037", "14"), { state: "started" });
});

test("leave-reminder tools answer unavailable while AI_REMINDERS is off", async () => {
  const context = await linked();
  context.state.reminders = false;
  const rule = { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" };
  assert.deepEqual(await context.tool("tool.set_leave_reminder", rule), { error: "unavailable" });
  assert.deepEqual(await context.tool("tool.list_leave_reminders"), { error: "unavailable" });
  assert.deepEqual(await context.tool("tool.delete_leave_reminder", { id: "rule1" }), { error: "unavailable" });
  assert.equal(context.record().rules ?? null, null);
  assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops);
  context.state.reminders = true;
  assert.ok((await context.tool("tool.set_leave_reminder", rule)).id);
});

const OTHER = "device-0002-abcdefgh";
const NEW_TOKEN = "ef".repeat(40);

test("a new link stores the device as its owner, and the same device updates normally", async () => {
  const context = setup();
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  assert.equal(context.record().device, DEVICE);
  assert.equal((await context.call("PUT", putBody({ alertToken: NEW_TOKEN }))).statusCode, 204);
  assert.equal(context.record().alertToken, NEW_TOKEN);
  assert.equal((await context.call("PUT", putBody({ takeover: true }))).statusCode, 204);
  assert.equal(context.record().device, DEVICE);
});

test("another device without takeover gets 409 and nothing changes", async () => {
  const context = await linked();
  const before = structuredClone(context.data.links.data);
  context.clock.at += 60_000;
  const response = await context.call("PUT", putBody({ device: OTHER, alertToken: NEW_TOKEN, allow: { alerts: false, live: false }, favourites: { folders: [] } }));
  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.payload, { error: "other_device" });
  assert.deepEqual(context.data.links.data, before);
  const free = await context.call("PUT", putBody({ device: OTHER, transaction: "free" }));
  assert.equal(free.statusCode, 409);
  assert.deepEqual(context.data.links.data, before);
  assert.deepEqual(context.revokes, []);
  assert.equal((await context.call("PUT", putBody({ device: OTHER, secret: `other-${"y".repeat(40)}`, takeover: true }))).statusCode, 404);
  assert.deepEqual(context.data.links.data, before);
});

test("takeover moves the tokens and snapshot, keeps clients and rules", async () => {
  const context = await linked();
  await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00" });
  await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "174", days: ["mon"], from: "07:30", to: "08:00" });
  await context.tool("tool.set_leave_reminder", { stop_code: "83139", service: "8", days: ["mon"], from: "07:30", to: "08:00", walk_minutes: 6 });
  const narrowed = { folders: [{ name: "Mine", stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14"], walk: 5 }] }] };
  const response = await context.call("PUT", putBody({ device: OTHER, takeover: true, alertToken: NEW_TOKEN, environment: "sandbox", starter: null, favourites: narrowed }));
  assert.equal(response.statusCode, 204);
  const stored = context.record();
  assert.equal(stored.device, OTHER);
  assert.equal(stored.alertToken, NEW_TOKEN);
  assert.equal(stored.environment, "sandbox");
  assert.equal(stored.starter, null);
  assert.deepEqual(Object.keys(stored.clients), [GRANT]);
  assert.deepEqual(Object.keys(stored.rules), ["rule1", "rule2", "rule3"]);
  assert.deepEqual(Object.keys(context.data.rules.data), ["rule1", "rule2", "rule3"]);
  assert.equal((await context.call("PUT", putBody())).statusCode, 409);
});

test("pushes after a takeover go to the new token only", async () => {
  const context = await linked();
  await context.call("PUT", putBody({ device: OTHER, takeover: true, alertToken: NEW_TOKEN }));
  assert.equal((await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" })).sent, true);
  assert.deepEqual(context.pushes.map((push) => push.token), [NEW_TOKEN]);
});

test("a link stored without a device adopts the first PUT's device", async () => {
  const context = await linked();
  delete context.record().device;
  assert.equal((await context.call("PUT", putBody({ device: OTHER }))).statusCode, 204);
  assert.equal(context.record().device, OTHER);
  assert.equal((await context.call("PUT", putBody())).statusCode, 409);
});

test("status says whether the asking device is the owner, and never shows the device id", async () => {
  const context = await linked();
  const status = async (extra) => (await context.call("POST", { link: LINK, secret: SECRET, action: "status", ...extra })).payload;
  assert.equal((await status({ device: DEVICE })).owner, true);
  assert.equal((await status({ device: OTHER })).owner, false);
  assert.equal("owner" in (await status({})), false);
  assert.equal("owner" in (await status({ device: "bad" })), false);
  assert.ok(!JSON.stringify(await status({ device: OTHER })).includes(DEVICE));
  await context.call("PUT", putBody({ device: OTHER, takeover: true }));
  assert.equal((await status({ device: DEVICE })).owner, false);
  assert.equal((await status({ device: OTHER })).owner, true);
});

test("any device holding the secret can pair, answer requests, remove clients and delete, without changing the owner", async () => {
  const context = await linked();
  const act = (extra) => context.call("POST", { link: LINK, secret: SECRET, device: OTHER, ...extra });
  assert.equal((await act({ action: "pair" })).statusCode, 200);
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", host: "claude.ai" });
  assert.equal((await act({ action: "request", request: REQUEST })).statusCode, 200);
  assert.equal((await act({ action: "approve", request: REQUEST })).statusCode, 204);
  const second = `second-request-${"s".repeat(10)}`;
  await context.internal({ op: "pairing.create", request: second, client: "Other" });
  assert.equal((await act({ action: "deny", request: second })).statusCode, 204);
  assert.equal((await act({ action: "remove", grant: GRANT })).statusCode, 204);
  assert.equal(context.record().device, DEVICE);
  assert.equal((await act({ action: "status" })).payload.owner, false);
  assert.equal((await context.call("DELETE", { link: LINK, secret: SECRET, device: OTHER })).statusCode, 204);
  assert.equal(context.record(), undefined);
});

const DAY_MS = 24 * 3600 * 1000;

test("activity stamps usedAt and keepAt at most once an hour", async () => {
  const context = await linked();
  assert.equal(context.record().usedAt ?? null, null);
  assert.equal(context.record().keepAt, NOW);
  await context.tool("tool.find_stops", { query: "orchard" });
  assert.equal(context.record().usedAt, NOW);
  context.clock.at += 59 * 60_000;
  await context.tool("tool.find_stops", { query: "orchard" });
  assert.equal(context.record().usedAt, NOW);
  assert.equal(context.record().keepAt, NOW);
  context.clock.at += 2 * 60_000;
  await context.tool("tool.find_stops", { query: "orchard" });
  assert.equal(context.record().usedAt, context.clock.at);
  assert.equal(context.record().keepAt, context.clock.at);
  const stamped = context.record().usedAt;
  context.clock.at += 2 * 3_600_000;
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard", grant: "g".repeat(24) }), { error: "unlinked" });
  assert.equal(context.record().usedAt, stamped);
});

test("a push and a live start also count as use", async () => {
  const alert = await linked();
  await alert.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  assert.equal(alert.record().usedAt, NOW);
  const live = await linked();
  await live.tool("tool.start_live_activity", { stop_code: "09037", service: "14" });
  assert.equal(live.record().usedAt, NOW);
});

test("a PUT refreshes keepAt and keeps usedAt", async () => {
  const context = await linked();
  await context.tool("tool.find_stops", { query: "orchard" });
  context.clock.at += 5 * DAY_MS;
  await context.call("PUT", putBody());
  assert.equal(context.record().usedAt, NOW);
  assert.equal(context.record().keepAt, context.clock.at);
  assert.equal(context.record().updatedAt, context.clock.at);
});

test("a link expires only when both the app's refresh and its last use are over 90 days old", async () => {
  const context = await linked();
  const status = async () => (await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).statusCode;
  context.record().updatedAt = NOW - 100 * DAY_MS;
  context.record().usedAt = NOW - 10 * DAY_MS;
  assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops);
  assert.equal(await status(), 200);
  context.record().updatedAt = NOW - 100 * DAY_MS;
  context.record().usedAt = NOW - 91 * DAY_MS;
  assert.deepEqual(await context.tool("tool.find_stops", { query: "orchard" }), { error: "unlinked" });
  assert.equal(await status(), 404);
  context.record().updatedAt = NOW - 10 * DAY_MS;
  context.record().usedAt = null;
  assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops);
  context.record().updatedAt = NOW - 91 * DAY_MS;
  context.record().usedAt = NOW - 89 * DAY_MS;
  assert.ok((await context.tool("tool.find_stops", { query: "orchard" })).stops);
});

test("the sweep keeps a link an AI used yesterday and deletes one idle for 91 days", async () => {
  const context = await linked();
  const idle = `link-${"d".repeat(36)}`;
  const legacy = `link-${"e".repeat(36)}`;
  context.data.links.data[LINK].updatedAt = NOW - 200 * DAY_MS;
  context.data.links.data[LINK].usedAt = NOW - DAY_MS;
  context.data.links.data[LINK].keepAt = NOW - DAY_MS;
  context.data.links.data[idle] = { secretHash: "x", updatedAt: NOW - 91 * DAY_MS, usedAt: NOW - 91 * DAY_MS, keepAt: NOW - 91 * DAY_MS };
  context.data.links.data[legacy] = { secretHash: "y", updatedAt: NOW - 200 * DAY_MS, usedAt: NOW - DAY_MS };
  const revoked = [];
  const run = () => sweep({ links: () => context.data.links, pairings: () => context.data.pairings, ruleIndex: () => context.data.rules, revoke: async (body) => { revoked.push(body.link); }, now: () => NOW, log: { warn() {} } });
  assert.deepEqual(await run(), { pairings: 0, expired: 1, revoked: 0, pending: 0 });
  assert.deepEqual(revoked, [idle]);
  assert.equal(context.data.links.data[idle], undefined);
  assert.ok(context.data.links.data[LINK]);
  assert.equal(context.data.links.data[legacy].keepAt, NOW - DAY_MS);
  assert.deepEqual(await run(), { pairings: 0, expired: 0, revoked: 0, pending: 0 });
  assert.deepEqual(revoked, [idle]);
});

test("a leave alert carries content-available so the app can refresh in the background", async () => {
  const context = await linked();
  await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" });
  assert.equal(context.pushes[0].payload.aps["content-available"], 1);
  assert.ok(context.pushes[0].payload.aps.alert["title-loc-key"]);
  assert.equal(leavePush({ link: LINK, service: "14", stopCode: "09037", stopName: "A", minutes: 1, eta: NOW, now: NOW }).payload.aps["content-available"], 1);
});

test("PUT passes only a well-formed RevenueCat customer, the address and the link to the Pro check", async () => {
  const context = setup();
  const seen = [];
  context.state.status = async (transaction, customer, extra) => { seen.push([transaction, customer, extra.ip, extra.scope]); return { owner: customer === RC ? "rc-owner" : null, expires: NOW + 1000 }; };
  const first = fakeResponse();
  await context.handler({ method: "PUT", body: putBody({ transaction: undefined, customer: RC }), headers: {}, ip: "6.6.6.6" }, first);
  assert.equal(first.statusCode, 204);
  assert.deepEqual(seen, [[undefined, RC, "6.6.6.6", LINK]]);
  assert.equal(context.record().owner, "rc-owner");
  assert.equal(context.record().proUntil, NOW + 1000);
  for (const bad of ["x", "$RCAnonymousID:abc", `$RCAnonymousID:${"A".repeat(32)}`, `$RCAnonymousID:${"a".repeat(33)}`, 7, "a\nb"]) {
    seen.length = 0;
    const out = fakeResponse();
    await context.handler({ method: "PUT", body: putBody({ transaction: undefined, customer: bad }), headers: {}, ip: "6.6.6.6" }, out);
    assert.equal(out.statusCode, 403, JSON.stringify(bad));
    assert.equal(seen[0][1], null);
    await context.call("PUT", putBody({ transaction: "pro" }));
  }
});

test("PUT answers 503 when the Pro check is unavailable and 429 when it is rate limited, keeping the link", async () => {
  const context = await linked();
  for (const [flag, code] of [["unavailable", 503], ["limited", 429]]) {
    context.state.status = async () => ({ owner: null, expires: null, [flag]: true });
    const response = await context.call("PUT", putBody({ transaction: undefined, customer: RC }));
    assert.equal(response.statusCode, code);
    assert.ok(context.record());
    assert.deepEqual(context.revokes, []);
    const fresh = setup();
    fresh.state.status = context.state.status;
    assert.equal((await fresh.call("PUT", putBody({ customer: RC }))).statusCode, code);
    assert.deepEqual(fresh.data.links.data, {});
  }
});

test("a RevenueCat PUT moves a starter stored under the old unprefixed hash to the new owner", async () => {
  const context = await linked();
  context.state.status = async () => ({ owner: "new-owner", legacy: "old-owner", expires: null, proof: "revenuecat" });
  await context.data.starters.child(STARTER).set({ token: PUSH_TOKEN, environment: "production", owner: "old-owner", updatedAt: NOW, lastStartAt: null });
  assert.equal((await context.call("PUT", putBody({ transaction: undefined, customer: RC }))).statusCode, 204);
  assert.equal(context.record().owner, "new-owner");
  assert.equal(context.data.starters.data[STARTER].owner, "new-owner");
  await context.data.starters.child(STARTER).update({ owner: "someone-else" });
  await context.call("PUT", putBody({ transaction: undefined, customer: RC }));
  assert.equal(context.data.starters.data[STARTER].owner, "someone-else");
});

test("a leave reminder needs walk_minutes unless a favourite for that stop carries a walk", async () => {
  const context = await linked();
  const set = (extra) => context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:30", to: "08:00", walk_minutes: undefined, ...extra });
  assert.deepEqual(await set({ stop_code: "83139", service: "8" }), { error: "walk_needed" });
  assert.deepEqual(await set({ stop_code: "01012", service: "7" }), { error: "walk_needed" });
  assert.equal((await set({ stop_code: "83139", service: "8", walk_minutes: 7 })).id, "rule1");
  assert.equal((await set()).summary, "Bus 14 at Orchard Stn, Mon 07:30-08:00, 5 min walk");
  assert.equal(context.record().rules.rule2.walk, 5);
  assert.equal((await set({ walk_minutes: 9 })).id, "rule3");
  assert.equal(context.record().rules.rule3.walk, 9);
});

test("PUT reads the shared field as favourites when favourites is absent, and ignores a bad one", async () => {
  const good = setup();
  assert.equal((await good.call("PUT", putBody({ favourites: undefined, shared: favourites }))).statusCode, 204);
  assert.equal(good.record().favourites.folders[0].stops[0].walk, 5);
  for (const value of [true, "x", 7, [], { folders: "x" }, { folders: [{ name: "", stops: [{ code: "1" }] }] }]) {
    const context = setup();
    assert.equal((await context.call("PUT", putBody({ favourites: undefined, shared: value }))).statusCode, 204, JSON.stringify(value));
    assert.equal(context.record().favourites ?? null, null);
  }
  const both = setup();
  assert.equal((await both.call("PUT", putBody({ shared: { folders: [] } }))).statusCode, 204);
  assert.equal(both.record().favourites.folders.length, 2);
});

test("a PUT that carries no favourites stores none, and the AI tools never depend on them", async () => {
  const context = await linked();
  assert.ok(context.record().favourites);
  assert.equal((await context.call("PUT", putBody({ favourites: undefined }))).statusCode, 204);
  assert.equal(context.record().favourites ?? null, null);
  assert.deepEqual(await context.tool("tool.list_favourites"), { shared: false, folders: [] });
  assert.equal((await context.tool("tool.get_arrivals", { stop_code: "01012", services: ["7"] })).stop_name, "Hotel Grand");
  assert.equal((await context.tool("tool.plan_trip", { from: { stop_code: "09037" }, to: { stop_code: "22222" } })).options.length, 2);
});

test("the put log line carries the proof type and nothing identifying", async () => {
  const lines = [];
  const context = setup();
  context.state.status = async (transaction, customer) => ({ owner: "o", expires: null, proof: customer ? "revenuecat" : "apple" });
  const log = { info: (line) => lines.push(line), warn() {}, error() {} };
  const { makeAILinkHandler } = require("../src/aiLink");
  const handler = makeAILinkHandler({ links: () => context.data.links, pairings: () => context.data.pairings, starters: () => context.data.starters, ruleIndex: () => context.data.rules, proOwner: async () => "o", proStatus: (t, c) => context.state.status(t, c), fetchStop: async () => [], makeAPNs: () => ({}), revoke: async () => {}, secret: () => AI, now: () => NOW, log });
  for (const extra of [{}, { customer: RC, transaction: undefined }]) {
    await handler({ method: "PUT", body: putBody(extra), headers: {} }, fakeResponse());
  }
  assert.deepEqual(lines, ["aiLink put created production proof=apple stops=3", "aiLink put replaced production proof=revenuecat stops=3"]);
  assert.ok(lines.every((line) => !line.includes("RCAnonymousID") && !line.includes(LINK)));
});

test("peek shows the assistant's name from the request id alone, and nothing else", async () => {
  const context = setup();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", host: "claude.ai" });
  context.clock.at += 7_000;
  const asked = async (request, headers) => { const out = fakeResponse(); await context.handler({ method: "POST", body: { action: "peek", request }, headers: headers ?? {} }, out); return out; };
  assert.deepEqual((await asked(REQUEST)).payload, { client: "Claude", host: "claude.ai", age: 7 });
  assert.deepEqual((await asked(REQUEST)).payload, { client: "Claude", host: "claude.ai", age: 7 });
  assert.equal(context.data.pairings.data[REQUEST].state, "pending");
  assert.equal(context.data.pairings.data[REQUEST].link, undefined);
});

test("peek answers the same 404 for unknown, malformed, approved, denied and expired requests", async () => {
  const context = await linked();
  const asked = async (request) => { const out = fakeResponse(); await context.handler({ method: "POST", body: { action: "peek", request }, headers: {}, ip: "9.9.9.9" }, out); return out; };
  const second = `second-${"r".repeat(20)}`;
  const third = `third-${"t".repeat(20)}`;
  const fourth = `fourth-${"u".repeat(20)}`;
  for (const id of [REQUEST, second, third, fourth]) await context.internal({ op: "pairing.create", request: id, client: "Claude" });
  await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE });
  await context.call("POST", { link: LINK, secret: SECRET, action: "deny", request: second });
  const outcomes = [];
  for (const id of [REQUEST, second, `nope-${"n".repeat(24)}`, "bad", undefined, 5, "x".repeat(200)]) {
    const out = await asked(id);
    outcomes.push([out.statusCode, out.payload]);
  }
  assert.deepEqual(outcomes, Array(7).fill([404, "not found"]));
  assert.equal((await asked(third)).statusCode, 200);
  context.clock.at += 600_001;
  const old = await asked(fourth);
  assert.deepEqual([old.statusCode, old.payload], [404, "not found"]);
  assert.deepEqual(context.data.pairings.data[REQUEST].state, "approved");
});

test("peek is limited to 30 a minute per address and 20 per request, and keys no record for random ids", async () => {
  const context = setup();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  const asked = async (request, address) => { const out = fakeResponse(); await context.handler({ method: "POST", body: { action: "peek", request }, headers: { "x-forwarded-for": `1.2.3.4, ${address}` }, ip: "10.0.0.1" }, out); return out.statusCode; };
  for (let i = 0; i < 20; i += 1) assert.equal(await asked(REQUEST, "8.8.8.8"), 200, `peek ${i}`);
  assert.equal(await asked(REQUEST, "8.8.8.8"), 429);
  assert.equal(await asked(REQUEST, "8.8.4.4"), 429);
  for (let i = 0; i < 9; i += 1) assert.equal(await asked(`nope-${String(i).padStart(2, "0")}${"n".repeat(20)}`, "8.8.8.8"), 404, `random ${i}`);
  assert.equal(await asked(`nope-${"n".repeat(24)}`, "8.8.8.8"), 429);
  assert.equal(await asked(`nope-${"n".repeat(24)}`, "7.7.7.7"), 404);
  const keys = Object.keys(context.data.pairings.data).filter((key) => key !== REQUEST);
  assert.equal(keys.length, 3);
  assert.ok(keys.every((key) => key.startsWith("peek:") && !key.includes("8.8")));
  context.clock.at += 60_000;
  assert.equal(await asked(`nope-${"n".repeat(24)}`, "8.8.8.8"), 404);
  assert.equal(await asked(REQUEST, "8.8.8.8"), 429);
  context.clock.at += 600_000;
  assert.equal(await asked(REQUEST, "5.5.5.5"), 404);
});

test("the sweep removes idle peek counters", async () => {
  const context = setup();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  const out = fakeResponse();
  await context.handler({ method: "POST", body: { action: "peek", request: REQUEST }, headers: {}, ip: "8.8.8.8" }, out);
  assert.equal(Object.keys(context.data.pairings.data).filter((key) => key.startsWith("peek:")).length, 1);
  context.clock.at += 16 * 60_000;
  await sweep({ links: () => context.data.links, pairings: () => context.data.pairings, ruleIndex: () => context.data.rules, revoke: async () => {}, now: () => context.clock.at, log: { warn() {} } });
  assert.deepEqual(Object.keys(context.data.pairings.data), []);
});

test("a request with a match shows three stable choices, approves only with the right one, once", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", host: "claude.ai", match: 47 });
  const peek = async (ip = "4.4.4.4") => { const out = fakeResponse(); await context.handler({ method: "POST", body: { action: "peek", request: REQUEST }, headers: {}, ip }, out); return out.payload; };
  const first = await peek();
  assert.deepEqual(Object.keys(first).sort(), ["age", "choices", "client", "host"]);
  assert.equal(first.choices.length, 3);
  assert.equal(new Set(first.choices).size, 3);
  assert.ok(first.choices.includes(47));
  assert.ok(first.choices.every((value) => Number.isInteger(value) && value >= 10 && value <= 99));
  for (let i = 0; i < 6; i += 1) {
    context.clock.at += 1000;
    assert.deepEqual((await peek(`9.9.9.${i}`)).choices, first.choices);
  }
  const asked = await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: REQUEST });
  assert.deepEqual(asked.payload.choices, first.choices);
  const approve = (extra) => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE, ...extra });
  assert.equal((await approve({ match: "47" })).statusCode, 403);
});

test("a wrong or missing match burns the request and counts against the hourly cap", async () => {
  for (const extra of [{ match: 48 }, {}, { match: "47" }, { match: null }]) {
    const context = await linked();
    await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", match: 47 });
    const approve = (more = extra) => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE, ...more });
    const wrong = await approve();
    assert.equal(wrong.statusCode, 403, JSON.stringify(extra));
    assert.deepEqual(wrong.payload, { error: "wrong_match" });
    assert.equal(context.record().counters.approve.n, 1);
    assert.equal((await approve({ match: 47 })).statusCode, 404);
    assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "denied" });
    const out = fakeResponse();
    await context.handler({ method: "POST", body: { action: "peek", request: REQUEST }, headers: {}, ip: "3.3.3.3" }, out);
    assert.equal(out.statusCode, 404);
  }
  const capped = await linked();
  for (let i = 0; i < 10; i += 1) {
    const request = `burn-${String(i).padStart(2, "0")}${"b".repeat(20)}`;
    await capped.internal({ op: "pairing.create", request, client: "Claude", match: 20 });
    assert.equal((await capped.call("POST", { link: LINK, secret: SECRET, action: "approve", request, device: DEVICE, match: 21 })).statusCode, 403);
  }
  await capped.internal({ op: "pairing.create", request: REQUEST, client: "Claude", match: 20 });
  assert.equal((await capped.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE, match: 20 })).statusCode, 429);
});

test("the right match approves once, and the choices differ per request but never reveal which is right", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", match: 61 });
  const approve = () => context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE, match: 61 });
  assert.equal((await approve()).statusCode, 204);
  assert.equal((await approve()).statusCode, 404);
  assert.deepEqual((await context.internal({ op: "pairing.status", request: REQUEST })).payload, { state: "approved", link: LINK });
  const positions = new Set();
  for (let i = 0; i < 40; i += 1) {
    const request = `shape-${String(i).padStart(2, "0")}${"s".repeat(20)}`;
    await context.internal({ op: "pairing.create", request, client: "Claude", match: 10 + (i % 90) });
    const out = fakeResponse();
    await context.handler({ method: "POST", body: { action: "peek", request }, headers: {}, ip: `2.2.2.${i}` }, out);
    assert.equal(new Set(out.payload.choices).size, 3);
    positions.add(out.payload.choices.indexOf(10 + (i % 90)));
  }
  assert.equal(positions.size, 3);
  const edge = fakeResponse();
  await context.internal({ op: "pairing.create", request: `edge-${"e".repeat(20)}`, client: "Claude", match: 99 });
  await context.handler({ method: "POST", body: { action: "peek", request: `edge-${"e".repeat(20)}` }, headers: {}, ip: "1.1.1.1" }, edge);
  assert.ok(edge.payload.choices.includes(99) && edge.payload.choices.every((value) => value >= 10 && value <= 99));
});

test("a request made without a match, and the legacy pair then approve path, behave as before", async () => {
  const context = await linked();
  await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", host: "claude.ai" });
  const out = fakeResponse();
  await context.handler({ method: "POST", body: { action: "peek", request: REQUEST }, headers: {}, ip: "4.4.4.4" }, out);
  assert.deepEqual(Object.keys(out.payload).sort(), ["age", "client", "host"]);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "request", request: REQUEST })).payload.choices, undefined);
  assert.equal((await context.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST, device: DEVICE, match: 55 })).statusCode, 204);
  const legacy = await linked();
  assert.equal((await legacy.call("POST", { link: LINK, secret: SECRET, action: "pair", device: DEVICE })).statusCode, 200);
  await legacy.internal({ op: "pairing.create", request: REQUEST, client: "Claude" });
  assert.equal((await legacy.call("POST", { link: LINK, secret: SECRET, action: "approve", request: REQUEST })).statusCode, 204);
});

test("pairing.create takes a match of 10 to 99 and refuses anything else", async () => {
  const context = setup();
  for (const bad of [9, 100, 4.5, "47", true, [], {}, -20]) {
    assert.deepEqual((await context.internal({ op: "pairing.create", request: REQUEST, client: "Claude", match: bad })).payload, { error: "bad_request" }, JSON.stringify(bad));
    assert.equal(context.data.pairings.data[REQUEST], undefined);
  }
  for (const good of [10, 99, null, undefined]) {
    const fresh = setup();
    assert.deepEqual((await fresh.internal({ op: "pairing.create", request: REQUEST, client: "Claude", match: good })).payload, { ok: true });
    assert.equal(fresh.data.pairings.data[REQUEST].match, good ?? undefined);
  }
});

test("the Pro lookup gate allows 6 an hour per link and 60 per address, and the sweep clears its counters", async () => {
  const { makeRcGate } = require("../src/rcGate");
  const data = memoryRef({});
  const clock = { at: NOW };
  const gate = makeRcGate({ store: () => data, salt: () => "salt", now: () => clock.at });
  for (let i = 0; i < 6; i += 1) assert.equal(await gate({ ip: `1.1.1.${i}`, scope: "link-1" }), true);
  assert.equal(await gate({ ip: "1.1.1.9", scope: "link-1" }), false);
  for (let i = 0; i < 60; i += 1) assert.equal(await gate({ ip: "2.2.2.2", scope: `link-${i + 10}` }), true);
  assert.equal(await gate({ ip: "2.2.2.2", scope: "link-99" }), false);
  assert.equal(await gate({ ip: "2.2.2.3", scope: "link-99" }), true);
  assert.equal(await gate({ ip: undefined, scope: undefined }), true);
  assert.ok(Object.keys(data.data).every((key) => key.startsWith("rc:") && !key.includes("1.1.1.1") && !key.includes("link-")));
  clock.at += 3_600_000;
  assert.equal(await gate({ ip: "2.2.2.2", scope: "link-99" }), true);
  const before = Object.keys(data.data).length;
  await sweep({ links: () => memoryRef({}), pairings: () => data, ruleIndex: () => memoryRef({}), revoke: async () => {}, now: () => clock.at, log: { warn() {} } });
  assert.ok(Object.keys(data.data).length < before);
});
