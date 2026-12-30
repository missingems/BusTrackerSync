const { next, nextStop, arrivalAlert, stopArrivalAlert, mergedService, withoutData } = require("./state");
const { payloadFor, arrivalPayload, arrivalHeaders, stopArrivalPayload, stopArrivalHeaders, isGone } = require("./apns");

const LTA_URL = "https://datamall2.mytransport.sg/ltaodataservice/v3/BusArrival";
const LTA_CONCURRENCY = 24;
const END_ATTEMPTS = 3;
const PROBE_AFTER = 30_000;
const ALERT_TIMEOUT = 5000;
const REQUIRED = {
  bus: ["token", "service", "stopCode", "environment", "tracked", "since", "createdAt"],
  stop: ["token", "stopCode", "environment", "expires", "createdAt"],
};

async function fetchStop(stopCode, accountKey, timeout = 8000) {
  const response = await fetch(`${LTA_URL}?BusStopCode=${stopCode}`, {
    headers: { AccountKey: accountKey, accept: "application/json" },
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    const said = await response.text().then((text) => (accountKey ? text.split(accountKey).join("<key>") : text).replace(/\s+/g, " ").trim().slice(0, 200), () => "");
    throw new Error(`LTA ${response.status} for ${stopCode}${said ? `: ${said}` : ""}`);
  }
  const body = await response.json();
  if (!Array.isArray(body?.Services)) throw new Error(`LTA answer without Services for ${stopCode}`);
  return body.Services;
}

async function inPool(items, size, work) {
  let index = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (index < items.length) {
      await work(items[index++]);
    }
  });
  await Promise.all(workers);
}

function patch(ref, id, token, values, guard) {
  return ref.child(id).transaction((current) => {
    if (current === null) return null;
    if (current.token !== token || (guard && !guard(current))) return;
    return values === null ? null : { ...current, ...values, ...(current.replaced ? { nextPollAt: null } : {}) };
  });
}

const FOLLOWING_MOVE = 20_000;

function followingMoved(result, registration) {
  const was = registration.trackedFollowing ?? null;
  const now = result.following ?? null;
  if (was === null || now === null) return was !== now;
  return Math.abs(was - now) >= FOLLOWING_MOVE;
}

const sameAlerts = (registration) => (current) =>
  (current.alerts?.count ?? null) === (registration.alerts?.count ?? null)
  && (current.alerts?.follow ?? null) === (registration.alerts?.follow ?? null)
  && JSON.stringify(current.alerts?.pending ?? []) === JSON.stringify(registration.alerts?.pending ?? []);

const sameStopAlerts = (registration) => (current) =>
  (current.stopAlerts?.count ?? null) === (registration.stopAlerts?.count ?? null)
  && JSON.stringify(current.stopAlerts?.seen ?? {}) === JSON.stringify(registration.stopAlerts?.seen ?? {});

function within(promise, ms) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function commitArrivalAlert({ ref, id, registration, service, at, stats, log }) {
  try {
    const { alerts, fire, changed } = arrivalAlert(registration, service, at);
    if (!changed && !fire) return null;
    const saved = await patch(ref, id, registration.token, { alerts }, sameAlerts(registration));
    if (!saved?.committed || !saved.snapshot?.exists()) return null;
    return fire;
  } catch (error) {
    stats.alertFailures += 1;
    log.warn?.(`Arrival alert for ${id} failed: ${error.message}`);
    return null;
  }
}

async function sendArrivalAlert({ ref, id, registration, service, fire, at, apns, stats, log, timeout }) {
  try {
    const response = await within(apns.send({
      token: registration.alertToken,
      environment: registration.environment,
      pushType: "alert",
      priority: 10,
      headers: arrivalHeaders({ id, fire, now: at }),
      payload: arrivalPayload({ registration, id, fire, operator: service?.Operator, now: at }),
      timeout,
      id,
    }), timeout);
    log.info?.(`APNs ${response.status} ${response.reason ?? ""} arrival ${id} ${registration.service}@${registration.stopCode} n=${fire.n} lead=${fire.lead ?? 0}`);
    if (response.status === 200) {
      stats.alerts += 1;
      return;
    }
    stats.alertFailures += 1;
    if (isGone(response)) await patch(ref, id, registration.token, { alertToken: null });
  } catch (error) {
    stats.alertFailures += 1;
    log.warn?.(`Arrival alert for ${id} failed: ${error.message}`);
  }
}

async function commitStopArrivalAlert({ ref, id, registration, services, at, stats, log }) {
  try {
    const { stopAlerts, fire, changed } = stopArrivalAlert(registration, services, at);
    if (!changed && !fire) return null;
    const saved = await patch(ref, id, registration.token, { stopAlerts }, sameStopAlerts(registration));
    if (!saved?.committed || !saved.snapshot?.exists()) return null;
    return fire;
  } catch (error) {
    stats.alertFailures += 1;
    log.warn?.(`Stop arrival alert for ${id} failed: ${error.message}`);
    return null;
  }
}

async function sendStopArrivalAlert({ ref, id, registration, fire, at, apns, stats, log, timeout }) {
  try {
    const response = await within(apns.send({
      token: registration.alertToken,
      environment: registration.environment,
      pushType: "alert",
      priority: 10,
      headers: stopArrivalHeaders({ id, fire, now: at }),
      payload: stopArrivalPayload({ registration, id, fire, now: at }),
      timeout,
      id,
    }), timeout);
    log.info?.(`APNs ${response.status} ${response.reason ?? ""} stop-arrival ${id} stop@${registration.stopCode} n=${fire.n} buses=${fire.buses.map((b) => b.service).join(",")}`);
    if (response.status === 200) {
      stats.alerts += 1;
      return;
    }
    stats.alertFailures += 1;
    if (isGone(response)) await patch(ref, id, registration.token, { alertToken: null });
  } catch (error) {
    stats.alertFailures += 1;
    log.warn?.(`Stop arrival alert for ${id} failed: ${error.message}`);
  }
}

async function pollRound({ ref, accountKey, apns, fetcher = fetchStop, alertTimeout = ALERT_TIMEOUT, now = () => Date.now(), log = console }) {
  const started = now();
  const byPoll = ref.orderByChild("nextPollAt");
  const [dueSnapshot, upcomingSnapshot] = await Promise.all([
    byPoll.endAt(started).get(),
    byPoll.startAfter(started).limitToFirst(1).get(),
  ]);
  const registrations = dueSnapshot.val() ?? {};
  const upcoming = Object.values(upcomingSnapshot.val() ?? {});
  const stats = { stops: 0, activities: 0, waiting: upcoming.length, updates: 0, ends: 0, removed: 0, ltaErrors: 0, failures: 0, alerts: 0, alertFailures: 0 };
  const byStop = {};
  let soonest = Math.min(Infinity, ...upcoming.map((registration) => registration.nextPollAt));
  const due = (at) => { soonest = Math.min(soonest, at); };
  for (const [id, registration] of Object.entries(registrations)) {
    const required = REQUIRED[registration.kind ?? "bus"] ?? REQUIRED.bus;
    if (required.some((field) => registration[field] == null)) {
      log.warn?.(`Removing ${id}: missing ${required.filter((field) => registration[field] == null).join(", ")}`);
      stats.removed += 1;
      await ref.child(id).remove();
      continue;
    }
    (byStop[registration.stopCode] ??= []).push([id, registration]);
  }

  const waited = (entries) => Math.min(...entries.map(([, registration]) => registration.lastPushAt ?? 0));
  const stops = Object.entries(byStop).sort(([, a], [, b]) => waited(a) - waited(b));
  await inPool(stops, LTA_CONCURRENCY, async ([stopCode, entries]) => {
    let services = null;
    try {
      services = await fetcher(stopCode, accountKey);
      stats.stops += 1;
    } catch (error) {
      stats.ltaErrors += 1;
      log.warn?.(error.message);
      due(started);
    }

    await Promise.all(entries.map(async ([id, registration]) => {
      const at = now();
      const stop = registration.kind === "stop";
      const fetched = services !== null;
      const service = stop || !fetched ? null : mergedService(services, registration.service);
      const result = !fetched ? withoutData(registration, at) : stop ? nextStop(registration, services, at) : next(registration, service, at);
      if (!fetched && result.action === "none") {
        stats.activities += 1;
        if ((registration.failingSince ?? null) === result.failingSince) return;
        try {
          await patch(ref, id, registration.token, { failingSince: result.failingSince });
        } catch (error) {
          stats.failures += 1;
          log.warn?.(`poll ${id} failed: ${error?.message ?? error}`);
        }
        return;
      }
      stats.activities += 1;
      const fire = fetched && !stop && result.action !== "end" ? await commitArrivalAlert({ ref, id, registration, service, at, stats, log }) : null;
      const stopFire = fetched && stop && result.action !== "end" ? await commitStopArrivalAlert({ ref, id, registration, services, at, stats, log }) : null;
      if ((fire || stopFire) && result.action === "none" && at - (registration.lastPushAt ?? 0) >= PROBE_AFTER) result.action = "update";
      const sendAlert = () => {
        if (fire) return Promise.resolve().then(() => sendArrivalAlert({ ref, id, registration, service, fire, at, apns, stats, log, timeout: alertTimeout }));
        if (stopFire) return Promise.resolve().then(() => sendStopArrivalAlert({ ref, id, registration, fire: stopFire, at, apns, stats, log, timeout: alertTimeout }));
        return null;
      };
      let alert = null;
      let gone = false;
      try {
        const nextPollAt = result.nextPollAt > at ? result.nextPollAt : null;
        if (result.action === "none") {
          alert = sendAlert();
          due(nextPollAt ?? at);
          const recovered = registration.failingSince != null ? { failingSince: null } : {};
          if (stop) {
            const blankSince = result.blankSince ?? null;
            if (nextPollAt !== (registration.nextPollAt ?? null) || blankSince !== (registration.blankSince ?? null) || registration.failingSince != null) await patch(ref, id, registration.token, { nextPollAt, blankSince, ...recovered });
          } else if (result.tracked && (nextPollAt || registration.nextPollAt || result.tracked !== registration.tracked || (result.served ?? 0) !== (registration.served ?? 0) || followingMoved(result, registration))) {
            await patch(ref, id, registration.token, { tracked: result.tracked, trackedFollowing: result.following ?? null, served: result.served ?? 0, nextPollAt, ...recovered });
          } else if (registration.failingSince != null) {
            await patch(ref, id, registration.token, recovered);
          }
          return;
        }

        const response = await apns.send({
          token: registration.token,
          environment: registration.environment,
          payload: payloadFor(result, at),
          priority: result.action === "end" || result.urgent ? 10 : 5,
          id,
          timeout: alertTimeout,
        });

        log.info?.(`APNs ${response.status} ${response.reason ?? ""} ${result.action}${result.why ? ` (${result.why})` : ""} ${id} ${registration.service ?? "stop"}@${registration.stopCode} ${registration.environment}`);
        if (isGone(response)) {
          gone = true;
          stats.removed += 1;
          await patch(ref, id, registration.token, null);
          return;
        }
        alert = sendAlert();
        if (response.status !== 200) {
          stats.failures += 1;
          log.warn?.(`APNs ${response.status} ${response.reason} for ${id}`);
          due(at);
          const attempts = (registration.endAttempts ?? 0) + 1;
          if (result.action === "end") {
            await patch(ref, id, registration.token, attempts >= END_ATTEMPTS ? null : { endAttempts: attempts });
          }
          return;
        }
        if (result.action === "end") {
          stats.ends += 1;
          await patch(ref, id, registration.token, null);
          return;
        }
        stats.updates += 1;
        due(nextPollAt ?? at);
        const saved = stop ? { last: result.last, blankSince: null, failingSince: result.failingSince ?? null } : { failingSince: result.failingSince ?? null, tracked: result.tracked, trackedFollowing: result.following ?? null, served: result.served ?? 0, last: result.last };
        await patch(ref, id, registration.token, { ...saved, lastPushAt: at, nextPollAt });
      } catch (error) {
        stats.failures += 1;
        log.warn?.(`poll ${id} failed: ${error?.message ?? error}`);
        due(at);
        if (!alert && !gone) alert = sendAlert();
      } finally {
        await alert;
      }
    }));
  });
  return { ...stats, registrations: Object.keys(registrations).length + upcoming.length, soonest: Number.isFinite(soonest) ? soonest : null };
}

async function pollFor(duration, interval, options) {
  const start = Date.now();
  const rounds = [];
  while (true) {
    const stats = await pollRound(options);
    rounds.push(stats);
    if (stats.registrations === 0 || stats.soonest === null) break;
    const wait = interval - ((Date.now() - start) % interval);
    if (Date.now() - start + wait + 8000 > duration || stats.soonest > start + duration - 8000) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return rounds;
}

module.exports = { pollRound, pollFor, fetchStop, inPool };
