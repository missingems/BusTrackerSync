const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { entitled, owner, proOwner, PRO_PRODUCT_IDS } = require("../src/entitlement");

const now = Date.parse("2026-11-02T08:00:00Z");
const transaction = (extra = {}) => ({
  bundleId: "sg.com.missingems.SGBusTime",
  productId: "sg.com.missingems.SGBusTime.pro.monthly",
  expiresDate: now + 86_400_000,
  ...extra,
});

test("an active Pro subscription is entitled", () => {
  assert.equal(entitled(transaction(), now), true);
  assert.equal(entitled(transaction({ productId: "sg.com.missingems.SGBusTime.pro.yearly" }), now), true);
  assert.equal(entitled(transaction({ productId: "sg.com.missingems.SGBusTime.pro.monthly.welcome" }), now), true);
  assert.equal(entitled(transaction({ productId: "sg.com.missingems.SGBusTime.pro.yearly.welcome" }), now), true);
  assert.equal(PRO_PRODUCT_IDS.size, 4);
});

test("expired, revoked, other products and other apps are not entitled", () => {
  assert.equal(entitled(transaction({ expiresDate: now - 1 }), now), false);
  assert.equal(entitled(transaction({ revocationDate: now - 1 }), now), false);
  assert.equal(entitled(transaction({ productId: "other" }), now), false);
  assert.equal(entitled(transaction({ bundleId: "com.example.app" }), now), false);
  assert.equal(entitled(undefined, now), false);
});

test("missing, oversized and unsigned transactions are rejected", async () => {
  assert.equal(await proOwner(undefined, now), null);
  assert.equal(await proOwner("x".repeat(20_000), now), null);
  const unsigned = [{ alg: "none" }, transaction()].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".";
  assert.equal(await proOwner(unsigned, now), null);
});

test("the owner is a stable hash of the original transaction", () => {
  const first = owner(transaction({ originalTransactionId: "2000000123456789" }));
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.equal(owner(transaction({ originalTransactionId: "2000000123456789", transactionId: "2000000999" })), first);
  assert.notEqual(owner(transaction({ originalTransactionId: "2000000987654321" })), first);
  assert.equal(owner(transaction()), null);
});

test("proCheck names why a registration is refused", async () => {
  const { proCheck, refusal } = require("../src/entitlement");
  assert.deepEqual(await proCheck(undefined, 0), { owner: null, reason: "no transaction" });
  assert.deepEqual(await proCheck("x".repeat(20_000), 0), { owner: null, reason: "transaction too long" });
  assert.deepEqual(await proCheck("a.b.c", 0), { owner: null, reason: "transaction not verified" });
  const base = { bundleId: "sg.com.missingems.SGBusTime", productId: "sg.com.missingems.SGBusTime.pro.monthly" };
  assert.equal(refusal({ ...base, bundleId: "other" }, 0), "other bundle");
  assert.equal(refusal({ ...base, productId: "sg.com.missingems.SGBusTime.aura" }, 0), "product sg.com.missingems.SGBusTime.aura");
  assert.equal(refusal({ ...base, revocationDate: 1 }, 0), "revoked");
  assert.equal(refusal({ ...base, expiresDate: 1 }, 5), "expired");
});

const RC = `$RCAnonymousID:${"a1".repeat(16)}`;
const RC_NOW = Date.parse("2026-12-12T09:00:00+08:00");
const rcOwnerOf = (original) => crypto.createHash("sha256").update(`rc:${original}`).digest("hex").slice(0, 32);
const rcReply = (body, status = 200) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const rcSubscriber = (entitlements, original = RC) => ({ request_date: new Date(RC_NOW).toISOString(), subscriber: { original_app_user_id: original, entitlements } });

test("RevenueCat: active, no expiry, expired, missing entitlement, unknown customer", async () => {
  const { revenueCatCheck } = require("../src/entitlement");
  const check = (body, status) => revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: rcReply(body, status), now: RC_NOW });
  const active = await check(rcSubscriber({ pro: { expires_date: new Date(RC_NOW + 86_400_000).toISOString() } }));
  assert.equal(active.owner, rcOwnerOf(RC));
  assert.equal(active.legacy, crypto.createHash("sha256").update(RC).digest("hex").slice(0, 32));
  assert.notEqual(active.owner, active.legacy);
  assert.equal(active.expires, RC_NOW + 86_400_000);
  const forever = await check(rcSubscriber({ pro: { expires_date: null } }));
  assert.equal(forever.owner, active.owner);
  assert.equal(forever.expires, null);
  assert.equal((await check(rcSubscriber({ pro: { expires_date: new Date(RC_NOW - 1000).toISOString() } }))).owner, null);
  assert.equal((await check(rcSubscriber({ other: { expires_date: null } }))).owner, null);
  assert.equal((await check(rcSubscriber({}))).reason, "no entitlement");
  assert.equal((await check(rcSubscriber({ pro: { expires_date: "garbage" } }))).owner, null);
  assert.equal((await check(rcSubscriber({ pro: { expires_date: null } }, ""))).owner, null);
  const missing = await check({}, 404);
  assert.deepEqual([missing.owner, missing.unavailable ?? false], [null, false]);
  for (const status of [401, 429, 500]) assert.equal((await check({}, status)).unavailable, true, String(status));
});

test("RevenueCat: the customer id must have the anonymous format, and the owner can never equal an Apple owner", async () => {
  const { revenueCatCheck, validCustomer } = require("../src/entitlement");
  let calls = 0;
  const counting = async () => { calls += 1; return { ok: true, status: 200, json: async () => rcSubscriber({ pro: { expires_date: null } }, "1234567890") }; };
  for (const bad of ["a/b c", "x", `$RCAnonymousID:${"A".repeat(32)}`, `$RCAnonymousID:${"a".repeat(31)}`, `$RCAnonymousID:${"a".repeat(32)}\n`, `rc:${"a".repeat(32)}`, 7, null, undefined, "$RCAnonymousID:" + "a1".repeat(16) + "/../x"]) {
    assert.equal(validCustomer(bad), false, String(bad));
    assert.equal((await revenueCatCheck({ customer: bad, secret: "sk_x", fetcher: counting, now: RC_NOW })).off, true);
  }
  assert.equal(calls, 0);
  assert.equal(validCustomer(RC), true);
  const found = await revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: counting, now: RC_NOW });
  assert.equal(found.owner, rcOwnerOf("1234567890"));
  assert.equal(found.owner === owner({ originalTransactionId: "1234567890" }), false);
});

test("RevenueCat: network failure, bad body, the request it sends, the secret and a skewed clock", async () => {
  const { revenueCatCheck } = require("../src/entitlement");
  const calls = [];
  const good = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => rcSubscriber({ pro: { expires_date: null } }, "orig") };
  };
  assert.equal((await revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: good, now: RC_NOW })).owner.length, 32);
  assert.equal(calls[0].url, `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(RC)}`);
  assert.equal(calls[0].options.headers.Authorization, "Bearer sk_x");
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal((await revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: async () => { throw new Error("offline"); }, now: RC_NOW })).unavailable, true);
  assert.equal((await revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }), now: RC_NOW })).unavailable, true);
  assert.equal((await revenueCatCheck({ customer: RC, secret: "", fetcher: good, now: RC_NOW })).off, true);
  const skewed = async () => ({ ok: true, status: 200, json: async () => ({ request_date: new Date(RC_NOW - 3 * 86_400_000).toISOString(), subscriber: { original_app_user_id: "orig", entitlements: { pro: { expires_date: new Date(RC_NOW - 86_400_000).toISOString() } } } }) });
  assert.equal((await revenueCatCheck({ customer: RC, secret: "sk_x", fetcher: skewed, now: RC_NOW })).owner, null);
});

test("proStatus consults RevenueCat only without a valid Apple transaction, caches, and limits lookups", async () => {
  const { makeProStatus } = require("../src/entitlement");
  const clock = { at: RC_NOW };
  const calls = [];
  const asked = [];
  const state = { reply: () => rcSubscriber({ pro: { expires_date: new Date(RC_NOW + 2 * 3_600_000).toISOString() } }, "orig"), allowed: true, down: false };
  const status = makeProStatus({
    secret: () => "sk_x",
    now: () => clock.at,
    fetcher: async (url) => {
      calls.push(url);
      if (state.down) throw new Error("offline");
      return { ok: true, status: 200, json: async () => state.reply() };
    },
    allow: async (who) => { asked.push(who); return state.allowed; },
  });
  const context = { ip: "5.5.5.5", scope: "link-1" };
  const first = await status("not a jws", RC, context);
  assert.deepEqual([first.owner, first.proof], [rcOwnerOf("orig"), "revenuecat"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(asked, [context]);
  await status("not a jws", RC, context);
  await status(undefined, RC, context);
  assert.equal(calls.length, 1);
  assert.equal(asked.length, 1);
  clock.at += 3_600_001 - 0;
  state.allowed = false;
  assert.deepEqual(await status("not a jws", RC, context), { owner: null, expires: null, limited: true });
  state.allowed = true;
  state.down = true;
  assert.deepEqual(await status("not a jws", RC, context), { owner: null, expires: null, unavailable: true });
  state.down = false;
  state.reply = () => rcSubscriber({});
  assert.deepEqual(await status("not a jws", RC, context), { owner: null, expires: null });
  const lookups = calls.length;
  await status("not a jws", RC, context);
  assert.equal(calls.length, lookups);
  clock.at += 5 * 60_000 + 1;
  await status("not a jws", RC, context);
  assert.equal(calls.length, lookups + 1);
  assert.deepEqual(await status("not a jws", "junk", context), { owner: null, expires: null });
  assert.deepEqual(await status("not a jws", null, context), { owner: null, expires: null });
  assert.equal(calls.length, lookups + 1);
  const off = makeProStatus({ secret: () => "", fetcher: async () => { throw new Error("must not be called"); } });
  assert.deepEqual(await off("not a jws", RC, context), { owner: null, expires: null });
});

test("a cached positive result stops being used once its entitlement has expired", async () => {
  const { makeProStatus } = require("../src/entitlement");
  const clock = { at: RC_NOW };
  let calls = 0;
  const status = makeProStatus({ secret: () => "sk_x", now: () => clock.at, fetcher: async () => { calls += 1; return { ok: true, status: 200, json: async () => rcSubscriber({ pro: { expires_date: new Date(RC_NOW + 600_000).toISOString() } }, "orig") }; } });
  assert.ok((await status(undefined, RC, {})).owner);
  clock.at += 300_000;
  assert.ok((await status(undefined, RC, {})).owner);
  assert.equal(calls, 1);
  clock.at += 400_000;
  assert.equal((await status(undefined, RC, {})).owner, null);
  assert.equal(calls, 2);
});
