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

test("RevenueCat fallback: active, no expiry, expired, missing entitlement, unknown customer", async () => {
  const { revenueCatCheck, proStatus } = require("../src/entitlement");
  const NOW = Date.parse("2026-12-12T09:00:00+08:00");
  const reply = (body, status = 200) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const subscriber = (entitlements, original = "$RCAnonymousID:abc") => ({ request_date: new Date(NOW).toISOString(), subscriber: { original_app_user_id: original, entitlements } });
  const check = (body, status) => revenueCatCheck({ customer: "$RCAnonymousID:abc", secret: "sk_x", fetcher: reply(body, status), now: NOW });

  const active = await check(subscriber({ pro: { expires_date: new Date(NOW + 86_400_000).toISOString() } }));
  assert.equal(active.owner, crypto.createHash("sha256").update("$RCAnonymousID:abc").digest("hex").slice(0, 32));
  assert.equal(active.expires, NOW + 86_400_000);
  const forever = await check(subscriber({ pro: { expires_date: null } }));
  assert.equal(forever.owner, active.owner);
  assert.equal(forever.expires, null);
  assert.equal((await check(subscriber({ pro: { expires_date: new Date(NOW - 1000).toISOString() } }))).owner, null);
  assert.equal((await check(subscriber({ other: { expires_date: null } }))).owner, null);
  assert.equal((await check(subscriber({}))).reason, "no entitlement");
  assert.equal((await check(subscriber({ pro: { expires_date: "garbage" } }))).owner, null);
  assert.equal((await check(subscriber({ pro: { expires_date: null } }, ""))).owner, null);
  const missing = await check({}, 404);
  assert.deepEqual([missing.owner, missing.unavailable ?? false], [null, false]);
  for (const status of [401, 429, 500]) assert.equal((await check({}, status)).unavailable, true, String(status));
});

test("RevenueCat fallback: network failure, bad body, timeout signal, secret and customer handling", async () => {
  const { revenueCatCheck, proStatus } = require("../src/entitlement");
  const NOW = Date.parse("2026-12-12T09:00:00+08:00");
  const calls = [];
  const good = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ request_date: new Date(NOW).toISOString(), subscriber: { original_app_user_id: "orig", entitlements: { pro: { expires_date: null } } } }) };
  };
  assert.equal((await revenueCatCheck({ customer: "a/b c", secret: "sk_x", fetcher: good, now: NOW })).owner.length, 32);
  assert.equal(calls[0].url, "https://api.revenuecat.com/v1/subscribers/a%2Fb%20c");
  assert.equal(calls[0].options.headers.Authorization, "Bearer sk_x");
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal((await revenueCatCheck({ customer: "a", secret: "sk_x", fetcher: async () => { throw new Error("offline"); }, now: NOW })).unavailable, true);
  assert.equal((await revenueCatCheck({ customer: "a", secret: "sk_x", fetcher: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }), now: NOW })).unavailable, true);
  assert.equal((await revenueCatCheck({ customer: "a", secret: "", fetcher: good, now: NOW })).off, true);
  assert.equal((await revenueCatCheck({ customer: undefined, secret: "sk_x", fetcher: good, now: NOW })).off, true);
  const skewed = async () => ({ ok: true, status: 200, json: async () => ({ request_date: new Date(NOW - 3 * 86_400_000).toISOString(), subscriber: { original_app_user_id: "orig", entitlements: { pro: { expires_date: new Date(NOW - 86_400_000).toISOString() } } } }) });
  assert.equal((await revenueCatCheck({ customer: "a", secret: "sk_x", fetcher: skewed, now: NOW })).owner, null);

  calls.length = 0;
  const bad = await proStatus({ transaction: "not a jws", customer: "a", secret: "sk_x", fetcher: good, now: NOW });
  assert.equal(bad.owner.length, 32);
  assert.equal(calls.length, 1);
  assert.deepEqual(await proStatus({ transaction: "not a jws", customer: "a", secret: "", fetcher: good, now: NOW }), { owner: null, expires: null });
  assert.deepEqual(await proStatus({ transaction: "not a jws", secret: "sk_x", fetcher: good, now: NOW }), { owner: null, expires: null });
  assert.equal(calls.length, 1);
  const down = await proStatus({ customer: "a", secret: "sk_x", fetcher: async () => { throw new Error("offline"); }, now: NOW });
  assert.deepEqual(down, { owner: null, expires: null, unavailable: true });
});
