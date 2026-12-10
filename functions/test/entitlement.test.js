const test = require("node:test");
const assert = require("node:assert/strict");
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
