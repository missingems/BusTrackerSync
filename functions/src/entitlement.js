const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { SignedDataVerifier, Environment } = require("@apple/app-store-server-library");

const BUNDLE_ID = "sg.com.missingems.SGBusTime";
const APP_APPLE_ID = 1487419506;
const PRO_PRODUCT_IDS = new Set([
  "sg.com.missingems.SGBusTime.pro.monthly",
  "sg.com.missingems.SGBusTime.pro.yearly",
  "sg.com.missingems.SGBusTime.pro.monthly.welcome",
  "sg.com.missingems.SGBusTime.pro.yearly.welcome",
]);
const MAX_LENGTH = 16_384;

let verifiers;

function makeVerifiers() {
  const roots = [fs.readFileSync(path.join(__dirname, "..", "certs", "AppleRootCA-G3.cer"))];
  return [
    new SignedDataVerifier(roots, true, Environment.PRODUCTION, BUNDLE_ID, APP_APPLE_ID),
    new SignedDataVerifier(roots, true, Environment.SANDBOX, BUNDLE_ID),
  ];
}

function entitled(transaction, now = Date.now()) {
  return transaction?.bundleId === BUNDLE_ID
    && PRO_PRODUCT_IDS.has(transaction.productId)
    && transaction.revocationDate == null
    && (transaction.expiresDate == null || transaction.expiresDate > now);
}

function owner(transaction) {
  const original = transaction?.originalTransactionId;
  if (original == null || original === "") return null;
  return crypto.createHash("sha256").update(String(original)).digest("hex").slice(0, 32);
}

async function proCheck(signedTransaction, now = Date.now()) {
  if (typeof signedTransaction !== "string") return { owner: null, reason: "no transaction" };
  if (signedTransaction.length > MAX_LENGTH) return { owner: null, reason: "transaction too long" };
  verifiers ??= makeVerifiers();
  for (const verifier of verifiers) {
    let transaction;
    try {
      transaction = await verifier.verifyAndDecodeTransaction(signedTransaction);
    } catch {
      continue;
    }
    if (entitled(transaction, now)) {
      const id = owner(transaction);
      return id ? { owner: id, reason: null, expires: transaction.expiresDate ?? null } : { owner: null, reason: "no original transaction id" };
    }
    return { owner: null, reason: refusal(transaction, now) };
  }
  return { owner: null, reason: "transaction not verified" };
}

function refusal(transaction, now) {
  if (transaction?.bundleId !== BUNDLE_ID) return "other bundle";
  if (!PRO_PRODUCT_IDS.has(transaction.productId)) return `product ${String(transaction.productId).slice(0, 80)}`;
  if (transaction.revocationDate != null) return "revoked";
  return "expired";
}

async function proOwner(signedTransaction, now = Date.now()) {
  return (await proCheck(signedTransaction, now)).owner;
}

const REVENUECAT_URL = "https://api.revenuecat.com/v1/subscribers/";
const REVENUECAT_ENTITLEMENT = "pro";
const REVENUECAT_TIMEOUT = 5000;
const REVENUECAT_SKEW = 10 * 60 * 1000;

async function revenueCatCheck({ customer, secret, fetcher = fetch, now = Date.now() }) {
  if (typeof customer !== "string" || !customer || typeof secret !== "string" || !secret) return { off: true, owner: null, reason: "no customer" };
  let response;
  try {
    response = await fetcher(`${REVENUECAT_URL}${encodeURIComponent(customer)}`, {
      headers: { Authorization: `Bearer ${secret}`, accept: "application/json" },
      signal: AbortSignal.timeout(REVENUECAT_TIMEOUT),
    });
  } catch {
    return { unavailable: true, owner: null, reason: "revenuecat unreachable" };
  }
  if (response.status === 404) return { owner: null, reason: "unknown customer" };
  if (!response.ok) return { unavailable: true, owner: null, reason: `revenuecat ${response.status}` };
  let body;
  try {
    body = await response.json();
  } catch {
    return { unavailable: true, owner: null, reason: "revenuecat bad body" };
  }
  const subscriber = body?.subscriber;
  const entitlement = subscriber?.entitlements?.[REVENUECAT_ENTITLEMENT];
  if (!entitlement) return { owner: null, reason: "no entitlement" };
  const expires = entitlement.expires_date == null ? null : Date.parse(entitlement.expires_date);
  if (Number.isNaN(expires)) return { owner: null, reason: "bad expiry" };
  const original = subscriber.original_app_user_id;
  if (typeof original !== "string" || !original) return { owner: null, reason: "no original user" };
  const stated = Date.parse(body.request_date);
  const reference = Number.isFinite(stated) && Math.abs(stated - now) <= REVENUECAT_SKEW ? stated : now;
  if (expires !== null && expires <= reference) return { owner: null, reason: "expired" };
  return { owner: crypto.createHash("sha256").update(original).digest("hex").slice(0, 32), reason: null, expires };
}

async function proStatus({ transaction, customer, secret, fetcher, now = Date.now() }) {
  const apple = await proCheck(transaction, now);
  if (apple.owner) return { owner: apple.owner, expires: apple.expires ?? null, proof: "apple" };
  if (customer == null || !secret) return { owner: null, expires: null };
  const found = await revenueCatCheck({ customer, secret, fetcher, now });
  if (found.unavailable) return { owner: null, expires: null, unavailable: true };
  return found.owner ? { owner: found.owner, expires: found.expires ?? null, proof: "revenuecat" } : { owner: null, expires: null };
}

module.exports = { proOwner, proCheck, proStatus, revenueCatCheck, refusal, owner, entitled, PRO_PRODUCT_IDS };
