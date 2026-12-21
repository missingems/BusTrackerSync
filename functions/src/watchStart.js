const { next, staleDate } = require("./state");
const { isDeadToken } = require("./apns");
const { clientIp } = require("./clientIp");

const STARTER = /^[A-Za-z0-9-]{32,64}$/;
const TOKEN = /^[0-9a-f]{32,512}$/;
const STOP = /^\d{5}$/;
const CUSTOMER = /^\$RCAnonymousID:[0-9a-f]{32}$/;
const SERVICE = /^[0-9A-Za-z]{1,5}$/;
const OPERATOR = /^[A-Za-z]{2,6}$/;
const ATTRIBUTES_TYPE = "BusActivityAttributes";
const MAX_TEXT = 80;
const START_GAP = 15_000;
const STARTER_LIFETIME = 45 * 24 * 3600 * 1000;
const HORIZON = 3600 * 1000;

function text(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;
}

function startPayload({ service, stopCode, stopName, road, operatorCode, destination }, contentState, now) {
  const attributes = { service, stopCode, stopName, road, remote: true };
  if (operatorCode) attributes.operatorCode = operatorCode;
  if (destination) attributes.destination = destination;
  return {
    aps: {
      timestamp: Math.floor(now / 1000),
      event: "start",
      "content-state": contentState,
      "attributes-type": ATTRIBUTES_TYPE,
      attributes,
      "input-push-token": 1,
      "stale-date": Math.floor(staleDate(now) / 1000),
      alert: { title: `Bus ${service}`, body: stopName },
    },
  };
}

function makeStartHandler({ starters, owners, activities, endedActivities, proOwner, proStatus, fetchStop, makeAPNs, emulated = false, now = () => Date.now() }) {
  return async (request, response) => {
    if (request.method === "DELETE") {
      const starter = String(request.query?.starter ?? "");
      if (!STARTER.test(starter)) return response.status(400).send("bad starter");
      await starters().child(starter).remove();
      return response.status(204).end();
    }

    const body = request.body ?? {};
    const starter = body.starter ?? "";
    if (!STARTER.test(starter)) return response.status(400).send("bad starter");

    if (request.method === "PUT") {
      const { token, environment, transaction, customer } = body;
      if (!TOKEN.test(token ?? "") || !["sandbox", "production"].includes(environment)) return response.status(400).send("bad registration");
      let owner;
      if (emulated) {
        owner = null;
      } else if (typeof customer === "string" && CUSTOMER.test(customer) && proStatus) {
        const check = await proStatus(transaction, customer, { ip: clientIp(request), scope: starter });
        if (check.limited) return response.status(429).send("slow down");
        if (check.unavailable) return response.status(503).send("try again");
        owner = check.owner;
      } else {
        owner = await proOwner(transaction);
      }
      if (!emulated && !owner) {
        await starters().child(starter).remove();
        return response.status(403).send("not pro");
      }
      const existing = (await starters().child(starter).get()).val();
      await starters().child(starter).set({
        token,
        environment,
        owner,
        updatedAt: now(),
        lastStartAt: existing?.lastStartAt ?? null,
      });
      return response.status(204).end();
    }

    if (request.method !== "POST") return response.status(405).end();

    const at = now();
    const record = (await starters().child(starter).get()).val();
    if (!record || at - (record.updatedAt ?? 0) > STARTER_LIFETIME) {
      if (record) await starters().child(starter).remove();
      return response.status(404).send("unknown starter");
    }

    if (body.action === "stop") {
      const id = record.owner ? (await owners().child(record.owner).get()).val() : null;
      if (id) {
        await activities().child(id).transaction((registration) => (registration === null ? null : { ...registration, replaced: at, nextPollAt: null }));
        if (endedActivities) await endedActivities().child(id).set(at);
      }
      return response.status(200).json({ state: id ? "stopped" : "none" });
    }

    if (body.action !== "start") return response.status(400).send("bad action");
    const { stopCode, service, stopName, road, operatorCode, destination } = body;
    const valid = STOP.test(stopCode ?? "") && SERVICE.test(service ?? "") && text(stopName) && text(road)
      && (operatorCode == null || OPERATOR.test(operatorCode))
      && (destination == null || text(destination));
    if (!valid) return response.status(400).send("bad start");

    const outcome = await startBus({ starters, starter, record, params: { stopCode, service, stopName, road, operatorCode, destination }, fetchStop, makeAPNs, at });
    if (outcome === "too_soon") return response.status(429).send("too soon");
    if (outcome === "unavailable") return response.status(502).send("arrivals unavailable");
    if (outcome === "nobus") return response.status(409).json({ state: "nobus" });
    if (outcome === "gone") return response.status(404).send("unknown starter");
    if (outcome === "failed") return response.status(502).send("push failed");
    return response.status(200).json({ state: "started" });
  };
}

async function startBus({ starters, starter, record, params, fetchStop, makeAPNs, at }) {
  if (at - (record.lastStartAt ?? 0) < START_GAP) return "too_soon";
  let services;
  try {
    services = await fetchStop(params.stopCode);
  } catch {
    return "unavailable";
  }
  const result = next(
    { tracked: at + HORIZON, since: at, createdAt: at },
    services.find((candidate) => candidate.ServiceNo === params.service),
    at,
  );
  if (result.action !== "update") return "nobus";

  await starters().child(starter).update({ lastStartAt: at });
  const apns = makeAPNs();
  let sent;
  try {
    sent = await apns.send({
      token: record.token,
      environment: record.environment,
      payload: startPayload(params, result.contentState, at),
      priority: 10,
    });
  } finally {
    apns.close();
  }
  if (isDeadToken(sent)) {
    await starters().child(starter).remove();
    return "gone";
  }
  return sent.status === 200 ? "started" : "failed";
}

module.exports = { makeStartHandler, startBus, startPayload, ATTRIBUTES_TYPE, STARTER_LIFETIME };
