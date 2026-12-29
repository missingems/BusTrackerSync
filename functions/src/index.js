const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase, ServerValue } = require("firebase-admin/database");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret, defineString, defineInt } = require("firebase-functions/params");
const { APNs, RecordingAPNs } = require("./apns");
const { pollFor, pollRound, fetchStop } = require("./poller");
const { makeRelayHandler, makeRelayedFetch } = require("./busRelay");
const { proOwner, proCheck, makeProStatus, validCustomer } = require("./entitlement");
const { makeRcGate } = require("./rcGate");
const { claim } = require("./owners");
const { makeOpsHandler } = require("./ops");
const { recordRun } = require("./stats");
const { makeSubscriptionHandler, fetchServiceAlerts, tick } = require("./serviceAlerts");
const { fetchForecast, refreshForecasts, makeForecastHandler } = require("./crowdForecast");
const { makeStartHandler } = require("./watchStart");
const { makeAILinkHandler, makeRevoke, sweep } = require("./aiLink");
const { makeCatalogue, fetchBusStops } = require("./aiStops");
const { makeLtaGate } = require("./aiLimit");
const { clientIp } = require("./clientIp");
const { pollAIRules } = require("./aiRules");
const { alertFields, stopAlertFields } = require("./alertFields");

initializeApp();

const REGION = "asia-southeast1";
const LTA_ACCOUNT_KEY = defineSecret("LTA_ACCOUNT_KEY");
const APNS_KEY = defineSecret("APNS_KEY");
const APNS_KEY_ID = defineString("APNS_KEY_ID");
const APNS_TEAM_ID = defineString("APNS_TEAM_ID", { default: "25WL36ABTN" });
const APNS_TOPIC = defineString("APNS_TOPIC", { default: "sg.com.missingems.SGBusTime.push-type.liveactivity" });
const POLL_SECONDS = defineInt("POLL_SECONDS", { default: 20 });
const OPS_SECRET = defineSecret("OPS_SECRET");
const OPS_ORIGINS = defineString("OPS_ORIGINS", { default: "https://missingems.github.io" });
const AI_LINK_SECRET = defineSecret("AI_LINK_SECRET");
const AI_WORKER_URL = defineString("AI_WORKER_URL", { default: "" });
const AI_REMINDERS = defineString("AI_REMINDERS", { default: "off" });
const REVENUECAT_SECRET = process.env.AI_REVENUECAT === "on" ? defineSecret("REVENUECAT_SECRET") : null;
const revenueCatKey = () => {
  try {
    return REVENUECAT_SECRET?.value() ?? "";
  } catch {
    return "";
  }
};

const emulated = process.env.FUNCTIONS_EMULATOR === "true";
const BUS_RELAY_URL = emulated || !process.env.GCLOUD_PROJECT ? "" : `https://${REGION}-${process.env.GCLOUD_PROJECT}.cloudfunctions.net/busRelay`;
const activities = () => getDatabase().ref("liveActivities");
const owners = () => getDatabase().ref("liveActivityOwners");
const endedActivities = () => getDatabase().ref("liveActivitiesEnded");
const proVerified = () => getDatabase().ref("liveActivityPro");
const PRO_REMEMBERED = 60 * 60 * 1000;
const ENDED_KEEP = 6 * 60 * 60 * 1000;
const pollStats = () => getDatabase().ref("liveActivityStats");
const alertSubscribers = () => getDatabase().ref("serviceAlertSubscribers");
const alertState = () => getDatabase().ref("serviceAlertState");
const crowdForecasts = () => getDatabase().ref("crowdForecast");
const starters = () => getDatabase().ref("liveActivityStarters");
const aiLinks = () => getDatabase().ref("aiLinks");
const aiPairing = () => getDatabase().ref("aiPairing");
const aiRules = () => getDatabase().ref("aiRules");
const aiOwners = () => getDatabase().ref("aiOwners");
const aiLta = makeLtaGate({ store: aiPairing });
let serviceHours = null;
const aiHours = () => (serviceHours ??= JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "serviceHours.json"), "utf8")));
const aiSalt = () => {
  try {
    return AI_LINK_SECRET.value();
  } catch {
    return "";
  }
};
const aiProStatus = makeProStatus({
  secret: revenueCatKey,
  allow: makeRcGate({ store: aiPairing, salt: aiSalt }),
});
const connectorProStatus = makeProStatus({
  secret: revenueCatKey,
  allow: makeRcGate({ prefix: "rcai", store: aiPairing, salt: aiSalt }),
});
const aiStops = makeCatalogue({
  store: () => getDatabase().ref("aiStops"),
  sequences: () => getDatabase().ref("serviceStops"),
  fetchStops: () => fetchBusStops(LTA_ACCOUNT_KEY.value(), aiLta.fetcher()),
});

async function record(rounds, started, error) {
  try {
    await recordRun(pollStats(), rounds, { started, finished: Date.now(), error }, ServerValue.increment);
  } catch (failure) {
    console.warn(`Poll stats not saved: ${failure.message}`);
  }
}

function makeAPNs(pushes = "liveActivityPushes") {
  const value = APNS_KEY.value().trim();
  if (value === "mock") {
    return new RecordingAPNs((push) => getDatabase().ref(pushes).push({ ...push, at: Date.now() }));
  }
  const key = emulated && value.startsWith("/") ? fs.readFileSync(value, "utf8") : value;
  return new APNs({ key, keyId: APNS_KEY_ID.value(), teamId: APNS_TEAM_ID.value(), topic: APNS_TOPIC.value() });
}

const ID = /^[A-Za-z0-9-]{8,64}$/;
const TOKEN = /^[0-9a-f]{32,256}$/;
const STOP = /^\d{5}$/;
const SERVICE = /^[0-9A-Za-z]{1,5}$/;

exports.liveActivity = onRequest({ region: REGION, maxInstances: 5, secrets: [AI_LINK_SECRET, ...(REVENUECAT_SECRET ? [REVENUECAT_SECRET] : [])] }, async (request, response) => {
  if (request.method === "DELETE") {
    const id = String(request.query.id ?? "");
    if (!ID.test(id)) return response.status(400).send("bad id");
    await endedActivities().child(id).set(Date.now());
    await activities().child(id).remove();
    return response.status(204).end();
  }
  if (request.method !== "PUT") return response.status(405).end();

  const { id, token, service, stopCode, tracked, since, expires, environment, transaction, customer } = request.body ?? {};
  const stop = request.body?.kind === "stop";
  const valid = ID.test(id ?? "") && TOKEN.test(token ?? "") && STOP.test(stopCode ?? "") && ["sandbox", "production"].includes(environment)
    && (stop ? Number.isFinite(expires) : SERVICE.test(service ?? "") && Number.isFinite(tracked) && Number.isFinite(since));
  if (!valid) {
    const failed = [
      ID.test(id ?? "") ? null : "id",
      TOKEN.test(token ?? "") ? null : "token",
      STOP.test(stopCode ?? "") ? null : "stopCode",
      ["sandbox", "production"].includes(environment) ? null : "environment",
    ].filter(Boolean);
    console.warn(`Registration refused 400 ${stop ? "stop" : "bus"}: ${failed.length ? failed.join(",") : "fields"}`);
    return response.status(400).send("bad registration");
  }
  const ref = activities().child(id);
  const [endedAt, existing] = await Promise.all([endedActivities().child(id).get().then((snapshot) => snapshot.val()), ref.get().then((snapshot) => snapshot.val())]);
  if (endedAt || existing?.replaced) {
    console.warn(`Registration refused 410 ${stop ? "stop" : "bus"}: ${endedAt ? "ended" : "replaced"}`);
    return response.status(410).send("gone");
  }
  const check = emulated ? { owner: null } : await proCheck(transaction);
  let owner = check.owner;
  let reason = check.reason;
  if (!emulated && !owner && validCustomer(customer)) {
    const verified = proVerified().child(crypto.createHash("sha256").update(customer).digest("hex").slice(0, 32));
    const remembered = await verified.get().then((snapshot) => snapshot.val()).catch(() => null);
    if (remembered?.owner && remembered.until > Date.now()) {
      owner = remembered.owner;
    } else {
      const granted = await aiProStatus(null, customer, { ip: clientIp(request), scope: id });
      if (granted.limited) {
        console.warn(`Registration refused 429 ${stop ? "stop" : "bus"} ${environment}: subscription check limit`);
        return response.status(429).send("slow down");
      }
      if (granted.unavailable) return response.status(503).send("try again");
      owner = granted.owner;
      reason = owner ? null : "no revenuecat entitlement";
      if (owner) await verified.set({ owner, until: Math.min(granted.expires ?? Infinity, Date.now() + PRO_REMEMBERED) }).catch(() => {});
    }
  }
  if (!emulated && !owner) {
    console.warn(`Registration refused 403 ${stop ? "stop" : "bus"} ${environment}: ${reason}`);
    return response.status(403).send("not pro");
  }
  if (owner) {
    const previous = await claim(owners(), activities(), owner, id);
    if (previous && previous !== id) await endedActivities().child(previous).set(Date.now());
  }

  const now = Date.now();
  const createdAt = existing?.createdAt ?? now;
  const stopFields = stop ? stopAlertFields(request.body) : null;
  const busFields = stop ? null : alertFields(request.body);
  const resetStopAlerts = stop && existing && (existing.alertWindow ?? null) !== (stopFields.alertWindow ?? null);
  await ref.update(stop ? {
    kind: "stop",
    token,
    stopCode,
    environment,
    expires: Math.round(expires * 1000),
    ...stopFields,
    ...(resetStopAlerts ? { stopAlerts: null } : {}),
    createdAt,
    updatedAt: now,
  } : {
    token,
    service,
    stopCode,
    environment,
    tracked: existing?.last && existing.token === token && (existing.visit ?? null) === busFields.visit ? existing.tracked : Math.round(tracked * 1000),
    since: Math.round(since * 1000),
    ...busFields,
    createdAt,
    updatedAt: now,
  });
  console.info(`Registration accepted ${stop ? "stop" : "bus"} ${environment}${existing ? " again" : ""}`);
  return response.status(204).end();
});

exports.busRelay = onRequest(
  {
    region: REGION, maxInstances: 1, concurrency: 40, cpu: 1, memory: "256MiB", timeoutSeconds: 10, secrets: [LTA_ACCOUNT_KEY],
    networkInterface: { network: "nextstop-egress", subnetwork: "nextstop-egress-sg" }, vpcEgress: "ALL_TRAFFIC",
  },
  makeRelayHandler({ accountKey: () => LTA_ACCOUNT_KEY.value() }),
);

exports.pollLiveActivities = onSchedule(
  { region: REGION, schedule: "every 1 minutes", timeoutSeconds: 60, maxInstances: 1, cpu: "gcf_gen1", secrets: [LTA_ACCOUNT_KEY, APNS_KEY] },
  async () => {
    const apns = makeAPNs();
    const started = Date.now();
    let rounds = [];
    let failure = null;
    const route = makeRelayedFetch({ url: BUS_RELAY_URL, isOff: async () => (await getDatabase().ref("busRelay/off").get()).val() === true, direct: fetchStop });
    try {
      rounds = await pollFor(58_000, POLL_SECONDS.value() * 1000, { ref: activities(), accountKey: LTA_ACCOUNT_KEY.value(), apns, fetcher: route.fetcher });
      if (rounds.some((round) => round.registrations > 0)) console.log(JSON.stringify(rounds));
      if (route.stats.relay + route.stats.direct + route.stats.refused + route.stats.relayErrors > 0) console.log(JSON.stringify({ route: route.stats }));
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      apns.close();
      await record(rounds, started, failure);
      await pruneEnded(started).catch((error) => console.warn(`Ended prune failed: ${error.message}`));
    }
  },
);

async function pruneEnded(now) {
  const old = await endedActivities().orderByValue().endAt(now - ENDED_KEEP).limitToFirst(200).get();
  const removals = {};
  old.forEach((child) => { removals[child.key] = null; });
  if (Object.keys(removals).length) await endedActivities().update(removals);
}

if (emulated) {
  exports.pollNow = onRequest({ region: REGION, secrets: [LTA_ACCOUNT_KEY, APNS_KEY] }, async (request, response) => {
    const apns = makeAPNs();
    const started = Date.now();
    try {
      const round = await pollRound({ ref: activities(), accountKey: LTA_ACCOUNT_KEY.value(), apns });
      await record([round], started, null);
      response.json(round);
    } finally {
      apns.close();
    }
  });
}

exports.serviceAlerts = onRequest({ region: REGION, maxInstances: 5 }, makeSubscriptionHandler({ ref: alertSubscribers }));

exports.pollServiceAlerts = onSchedule(
  { region: REGION, schedule: "every 1 minutes", timeoutSeconds: 60, maxInstances: 1, cpu: "gcf_gen1", secrets: [LTA_ACCOUNT_KEY, APNS_KEY] },
  async () => {
    const apns = makeAPNs("serviceAlertPushes");
    try {
      const result = await tick({
        fetchAlerts: () => fetchServiceAlerts(LTA_ACCOUNT_KEY.value()),
        stateRef: alertState(),
        subscribersRef: alertSubscribers(),
        apns,
      });
      if (!result.idle && !result.skipped) console.log(JSON.stringify(result));
    } finally {
      apns.close();
    }
  },
);

if (emulated) {
  exports.pollServiceAlertsNow = onRequest({ region: REGION, secrets: [LTA_ACCOUNT_KEY, APNS_KEY] }, async (request, response) => {
    const fixture = request.method === "POST" && request.body?.value ? request.body : null;
    const at = Number(request.query.at);
    const apns = makeAPNs("serviceAlertPushes");
    try {
      response.json(await tick({
        fetchAlerts: fixture ? async () => fixture : () => fetchServiceAlerts(LTA_ACCOUNT_KEY.value()),
        stateRef: alertState(),
        subscribersRef: alertSubscribers(),
        apns,
        now: Number.isFinite(at) && at > 0 ? () => at : undefined,
      }));
    } finally {
      apns.close();
    }
  });
}

exports.crowdForecast = onRequest({ region: REGION, maxInstances: 10 }, makeForecastHandler({ ref: crowdForecasts() }));

exports.pollCrowdForecast = onSchedule(
  { region: REGION, schedule: "every 15 minutes", timeZone: "Asia/Singapore", timeoutSeconds: 300, maxInstances: 1, secrets: [LTA_ACCOUNT_KEY] },
  async () => {
    const result = await refreshForecasts({
      ref: crowdForecasts(),
      fetchBody: (line) => fetchForecast(line, LTA_ACCOUNT_KEY.value()),
    });
    if (result.fresh.length || result.failed.length) console.log(JSON.stringify(result));
  },
);

if (emulated) {
  exports.pollCrowdForecastNow = onRequest({ region: REGION, secrets: [LTA_ACCOUNT_KEY] }, async (request, response) => {
    response.json(await refreshForecasts({
      ref: crowdForecasts(),
      fetchBody: (line) => fetchForecast(line, LTA_ACCOUNT_KEY.value()),
    }));
  });
}

exports.liveActivityStart = onRequest(
  { region: REGION, maxInstances: 5, secrets: [LTA_ACCOUNT_KEY, APNS_KEY, AI_LINK_SECRET, ...(REVENUECAT_SECRET ? [REVENUECAT_SECRET] : [])] },
  makeStartHandler({
    starters,
    owners,
    activities,
    endedActivities,
    proOwner,
    proStatus: aiProStatus,
    fetchStop: (stopCode) => fetchStop(stopCode, LTA_ACCOUNT_KEY.value()),
    makeAPNs: () => makeAPNs(),
    emulated,
  }),
);

const aiRevoke = makeRevoke({ url: () => AI_WORKER_URL.value(), secret: () => AI_LINK_SECRET.value() });

exports.aiLink = onRequest(
  { region: REGION, maxInstances: 10, secrets: [LTA_ACCOUNT_KEY, APNS_KEY, AI_LINK_SECRET, ...(REVENUECAT_SECRET ? [REVENUECAT_SECRET] : [])] },
  makeAILinkHandler({
    links: aiLinks,
    pairings: aiPairing,
    starters,
    proOwner,
    proStatus: connectorProStatus,
    stops: aiStops,
    ruleIndex: aiRules,
    owners: aiOwners,
    lta: aiLta,
    hours: aiHours,
    fetchTrainAlerts: () => fetchServiceAlerts(LTA_ACCOUNT_KEY.value()),
    crowdForecasts,
    fetchStop: (stopCode) => fetchStop(stopCode, LTA_ACCOUNT_KEY.value()),
    makeAPNs: () => makeAPNs(),
    revoke: aiRevoke,
    secret: () => AI_LINK_SECRET.value(),
    reminders: () => AI_REMINDERS.value() === "on",
    emulated,
  }),
);

exports.pollAILeaveRules = onSchedule(
  { region: REGION, schedule: "every 1 minutes", timeoutSeconds: 55, maxInstances: 1, secrets: [LTA_ACCOUNT_KEY, APNS_KEY] },
  async () => {
    const result = await pollAIRules({
      enabled: () => AI_REMINDERS.value() === "on",
      links: aiLinks,
      ruleIndex: aiRules,
      fetchStop: (stopCode) => aiLta.guard(() => fetchStop(stopCode, LTA_ACCOUNT_KEY.value())),
      makeAPNs: () => makeAPNs(),
      emulated,
    });
    if (!result.skipped && (result.due || result.fired || result.removed || result.failed)) console.log(JSON.stringify(result));
  },
);

exports.sweepAILinks = onSchedule(
  { region: REGION, schedule: "every 60 minutes", timeoutSeconds: 120, maxInstances: 1, secrets: [AI_LINK_SECRET] },
  async () => {
    const result = await sweep({ links: aiLinks, pairings: aiPairing, ruleIndex: aiRules, owners: aiOwners, revoke: aiRevoke });
    if (Object.values(result).some(Boolean)) console.log(JSON.stringify(result));
  },
);

exports.ops = onRequest(
  { region: REGION, maxInstances: 2, cors: false, secrets: [OPS_SECRET, LTA_ACCOUNT_KEY] },
  makeOpsHandler({
    db: getDatabase,
    secret: () => OPS_SECRET.value(),
    accountKey: () => LTA_ACCOUNT_KEY.value(),
    origins: () => OPS_ORIGINS.value().split(",").map((origin) => origin.trim()).filter(Boolean),
    emulated,
  }),
);
