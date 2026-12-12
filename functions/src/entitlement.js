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

module.exports = { proOwner, proCheck, refusal, owner, entitled, PRO_PRODUCT_IDS };
