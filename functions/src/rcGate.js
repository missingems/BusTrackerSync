const crypto = require("node:crypto");

const HOUR = 3_600_000;
const LIMIT = 6;
const IP_LIMIT = 60;
const SWEEP_AFTER = 15 * 60 * 1000;

function makeRcGate({ store, salt = () => "", now = () => Date.now(), prefix = "rc" }) {
  const hash = (value) => crypto.createHash("sha256").update(`${salt()}|${value}`).digest("hex").slice(0, 32);

  async function take(key, at, limit) {
    const bucket = Math.floor(at / HOUR);
    let allowed = false;
    await store().child(key).transaction((current) => {
      allowed = false;
      const used = current?.b === bucket ? current.n : 0;
      if (used >= limit) return current === null ? null : undefined;
      allowed = true;
      return { b: bucket, n: used + 1, createdAt: (bucket + 1) * HOUR - SWEEP_AFTER };
    });
    return allowed;
  }

  return async function allow({ ip, scope }) {
    const at = now();
    if (!(await take(`${prefix}:ip:${hash(ip ?? "unknown")}`, at, IP_LIMIT))) return false;
    return scope ? take(`${prefix}:scope:${hash(scope)}`, at, LIMIT) : true;
  };
}

module.exports = { makeRcGate, LIMIT, IP_LIMIT };
