const crypto = require("node:crypto");

const LTA_URL = "https://datamall2.mytransport.sg/ltaodataservice/v3/BusArrival";
const RELAY_TIMEOUT = 2500;
const RELAY_LTA_TIMEOUT = 2000;
const DIRECT_TIMEOUT = 5000;
const RELAY_GIVE_UP = 2;

function same(left, right) {
  const digest = (value) => crypto.createHash("sha256").update(String(value ?? "")).digest();
  return crypto.timingSafeEqual(digest(left), digest(right));
}

function makeRelayHandler({ accountKey, fetchImpl = fetch }) {
  return async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (request.method !== "GET") return void response.status(405).json({ error: "method" });
    if (!accountKey() || !same(request.get("X-Relay-Key"), accountKey())) return void response.status(401).json({ error: "key" });
    const stopCode = String(request.query.stop ?? "");
    if (!/^\d{5}$/.test(stopCode)) return void response.status(400).json({ error: "stop" });
    try {
      const reply = await fetchImpl(`${LTA_URL}?BusStopCode=${stopCode}`, {
        headers: { AccountKey: accountKey(), accept: "application/json" },
        signal: AbortSignal.timeout(RELAY_LTA_TIMEOUT),
      });
      const text = await reply.text();
      response.status(200).json({ status: reply.status, text });
    } catch (error) {
      response.status(502).json({ error: String(error.cause?.code ?? error.name) });
    }
  };
}

function makeRelayedFetch({ url, isOff = async () => false, direct, fetchImpl = fetch }) {
  const stats = { relay: 0, direct: 0, refused: 0, relayErrors: 0, reason: null };
  let off = null;
  const viaRelay = async (stopCode, accountKey) => {
    const response = await fetchImpl(`${url}?stop=${stopCode}`, {
      headers: { "X-Relay-Key": accountKey, accept: "application/json" },
      signal: AbortSignal.timeout(RELAY_TIMEOUT),
    });
    if (!response.ok) throw new Error(`relay ${response.status}`);
    const reply = await response.json();
    if (!Number.isInteger(reply?.status) || typeof reply.text !== "string") throw new Error("relay answer");
    return reply;
  };
  const fetcher = async (stopCode, accountKey) => {
    off ??= Promise.resolve().then(isOff).catch(() => false);
    if (url && !(await off) && stats.relayErrors < RELAY_GIVE_UP) {
      let reply = null;
      try {
        reply = await viaRelay(stopCode, accountKey);
      } catch (error) {
        stats.relayErrors += 1;
        stats.reason = String(error.cause?.code ?? (error.name === "Error" ? error.message : error.name)).slice(0, 60);
      }
      if (reply) {
        if (reply.status !== 200) {
          stats.refused += 1;
          throw new Error(`LTA ${reply.status} for ${stopCode} on the fixed address`);
        }
        const services = JSON.parse(reply.text)?.Services;
        if (!Array.isArray(services)) throw new Error(`LTA answer without Services for ${stopCode}`);
        stats.relay += 1;
        return services;
      }
    }
    const services = await direct(stopCode, accountKey, DIRECT_TIMEOUT);
    stats.direct += 1;
    return services;
  };
  return { fetcher, stats };
}

module.exports = { makeRelayHandler, makeRelayedFetch };
