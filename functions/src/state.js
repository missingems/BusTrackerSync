const { coordinate } = require("./geo");
const { stopsAway } = require("./stopsAway");

const REFERENCE_EPOCH = 978307200;

const ARRIVED_WINDOW = 60_000;
const LINGERING = 120_000;
const STALE_AFTER = 180_000;
const MAX_LIFETIME = 30 * 60_000;
const REPUSH_EVERY = 120_000;
const SHIFT_THRESHOLD = 10_000;
const FAR = 10 * 60_000;
const FAR_POLL = 50_000;
const STOP_BUSES = 5;
const STOP_WINDOW = 20 * 60_000;
const DEPARTED_AFTER = 30_000;
const ROLLOVER_GAP = 60_000;
const ROLLOVER_APART = 90_000;
const BUSES_SERVED = 2;
const BLANK_TOLERANCE = 90_000;
const STOP_SHIFT = 30_000;
const ALERT_LIMIT = 3;
const STOP_ALERT_LIMIT = 10;
const STOP_ALERT_BUSES = 5;
const STOP_ALERT_HOLD = 120_000;
const STOP_ALERT_ROLLOVER = 90_000;
const STOP_ALERT_SHIFT = 30_000;
const SERVICE_NO = /^[0-9A-Za-z]{1,5}$/;
const ARRIVING = 60_000;
const MAX_LEAD = 20;
const MAX_LEADS = 3;
const isLead = (lead) => Number.isInteger(lead) && lead >= 0 && lead <= MAX_LEAD;
const FOLLOW = 120_000;

function staleDate(now) {
  return now + STALE_AFTER;
}

function nextPollAt(arrival, now) {
  return arrival - now > FAR ? now + FAR_POLL : now;
}

function minutesAway(arrival, at) {
  return Math.floor((arrival - at) / 60_000);
}

function appleDate(ms) {
  return ms == null ? null : ms / 1000 - REFERENCE_EPOCH;
}

function arrivals(service) {
  return [service?.NextBus, service?.NextBus2, service?.NextBus3]
    .filter((bus) => bus && bus.EstimatedArrival)
    .map((bus) => ({ bus, time: Date.parse(bus.EstimatedArrival) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time);
}

function isNewBus({ previous, following, chosen, now }) {
  const gap = chosen - previous;
  if (!(gap > ROLLOVER_GAP)) return false;
  if (following != null) {
    return previous <= now + ROLLOVER_GAP && Math.abs(chosen - following) <= ROLLOVER_GAP;
  }
  return previous < now - DEPARTED_AFTER && gap > ROLLOVER_APART;
}

function contentState({ arrival, following, load, vehicle, since, hasArrived }) {
  const state = { since: appleDate(since), hasArrived };
  if (arrival != null) state.arrival = appleDate(arrival);
  if (following != null) state.following = appleDate(following);
  if (load) state.load = load;
  if (vehicle) state.vehicle = vehicle;
  return state;
}

function arrivedEnd(registration, now) {
  const last = registration.last ?? {};
  return {
    action: "end",
    tracked: registration.tracked,
    contentState: contentState({ ...last, arrival: registration.tracked, since: registration.since, hasArrived: true }),
    dismissalDate: now + LINGERING,
  };
}

function next(registration, service, now) {
  const { tracked, since, createdAt } = registration;

  if (registration.replaced || now - createdAt > MAX_LIFETIME || tracked < now - 10 * 60_000) {
    const last = registration.last ?? {};
    return {
      action: "end",
      tracked,
      contentState: contentState({ ...last, since, hasArrived: false }),
      dismissalDate: now,
    };
  }

  const list = arrivals(service).filter(({ time }) => time >= now - DEPARTED_AFTER);
  if (list.length === 0) {
    return tracked < now + ARRIVED_WINDOW ? arrivedEnd(registration, now) : { action: "none" };
  }

  const [chosen, after] = list;
  const rolled = registration.tracked != null
    && isNewBus({ previous: registration.tracked, following: registration.trackedFollowing ?? null, chosen: chosen.time, now });
  const served = (registration.served ?? 0) + (rolled ? 1 : 0);
  if (served >= BUSES_SERVED) {
    const gone = rolled ? registration.tracked : chosen.time;
    return {
      action: "end",
      tracked: gone,
      served: served + 1,
      contentState: contentState({
        arrival: gone,
        following: null,
        load: (rolled ? registration.last?.load : chosen.bus.Load) || null,
        vehicle: (rolled ? registration.last?.vehicle : chosen.bus.Type) || null,
        since: Math.min(since, gone),
        hasArrived: true,
      }),
      dismissalDate: now + LINGERING,
    };
  }
  if (served >= BUSES_SERVED - 1 && now >= chosen.time) {
    return {
      action: "end",
      tracked: chosen.time,
      served: served + 1,
      contentState: contentState({
        arrival: chosen.time,
        following: after?.time ?? null,
        load: chosen.bus.Load || null,
        vehicle: chosen.bus.Type || null,
        since: Math.min(since, chosen.time),
        hasArrived: true,
      }),
      dismissalDate: now + LINGERING,
    };
  }
  const snapshot = {
    arrival: chosen.time,
    following: after?.time ?? null,
    load: chosen.bus.Load || null,
    vehicle: chosen.bus.Type || null,
  };
  const last = registration.last && {
    arrival: registration.last.arrival,
    following: registration.last.following ?? null,
    load: registration.last.load ?? null,
    vehicle: registration.last.vehicle ?? null,
  };
  const changed = !last
    || Math.abs(last.arrival - snapshot.arrival) >= SHIFT_THRESHOLD
    || (last.following === null) !== (snapshot.following === null)
    || (snapshot.following !== null && Math.abs(last.following - snapshot.following) >= 30_000)
    || last.load !== snapshot.load
    || last.vehicle !== snapshot.vehicle;
  const due = now - (registration.lastPushAt ?? 0) >= REPUSH_EVERY;
  const shown = minutesAway(snapshot.arrival, now);
  const ticked = last != null && registration.lastPushAt != null
    && shown >= 0
    && shown !== minutesAway(last.arrival, registration.lastPushAt);
  const reached = registration.lastPushAt != null
    && registration.lastPushAt < snapshot.arrival
    && now >= snapshot.arrival;
  const urgent = !last || registration.lastPushAt == null || ticked || reached
    || (shown >= 0 && shown !== minutesAway(last.arrival, now));

  return {
    action: changed || due || ticked || reached ? "update" : "none",
    urgent,
    nextPollAt: nextPollAt(chosen.time, now),
    tracked: chosen.time,
    following: after?.time ?? null,
    served,
    last: snapshot,
    contentState: contentState({ ...snapshot, since: Math.min(since, chosen.time), hasArrived: false }),
    staleDate: staleDate(now),
  };
}

function alertLimitFor(registration) {
  const value = registration.alertLimit;
  if (!Number.isInteger(value) || value < 1) return ALERT_LIMIT;
  return Math.min(value, ALERT_LIMIT);
}

function alertLeadsFor(registration) {
  const chosen = Array.isArray(registration.alertLeads)
    ? [...new Set(registration.alertLeads.filter(isLead))].sort((a, b) => b - a).slice(0, MAX_LEADS)
    : [];
  if (chosen.length) return chosen;
  return registration.alertSoon === true ? [2, 0] : [0];
}

function leadWindow(lead) {
  return (lead + 1) * 60_000;
}

function arrivalAlert(registration, service, now) {
  const kept = registration.alerts ?? null;
  if (!registration.alertToken) return { alerts: kept, fire: null, changed: false };

  const leads = alertLeadsFor(registration);
  const list = arrivals(service).filter(({ time }) => time >= now - DEPARTED_AFTER);
  const before = kept ?? { count: 0, follow: null };
  let follow = before.follow ?? null;
  let pending = Array.isArray(before.pending) ? before.pending.filter((lead) => leads.includes(lead)) : [];

  if (follow != null && now > follow + DEPARTED_AFTER) {
    follow = null;
    pending = [];
  }
  let followed = null;
  if (follow != null) {
    const near = list
      .filter(({ time }) => Math.abs(time - follow) <= FOLLOW)
      .sort((a, b) => Math.abs(a.time - follow) - Math.abs(b.time - follow))[0];
    if (near) {
      follow = near.time;
      followed = near;
    }
  }

  const first = list[0];
  let count = before.count ?? 0;
  let fire = null;

  if (follow == null && first && first.time - now < leadWindow(leads[0])) {
    const open = kept == null ? leads.filter((lead) => first.time >= registration.since + leadWindow(lead)) : leads;
    if (open.length === 0) {
      follow = first.time;
    } else if (count < alertLimitFor(registration)) {
      count += 1;
      follow = first.time;
      followed = first;
      pending = open;
    }
  }

  if (followed && pending.length) {
    const due = pending.filter((lead) => follow - now < leadWindow(lead));
    if (due.length) {
      const lead = Math.min(...due);
      pending = pending.filter((value) => !due.includes(value));
      const next = list.filter(({ time }) => time > follow + DEPARTED_AFTER).slice(0, 2).map(({ time }) => time);
      const away = registration.routeStops
        ? stopsAway(coordinate(followed.bus?.Latitude, followed.bus?.Longitude), registration.routeStops, { etaSeconds: Math.max(0, (follow - now) / 1000) })
        : null;
      fire = { bus: followed.bus, time: follow, n: count, stage: lead === 0 ? "arr" : "soon", lead, next, ...(away != null ? { stopsAway: away } : {}) };
    }
  }

  const alerts = pending.length ? { count, follow, pending } : { count, follow };
  const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  const changed = kept == null || kept.count !== count || (kept.follow ?? null) !== follow || !same(Array.isArray(kept.pending) ? kept.pending : [], pending);
  return { alerts, fire, changed };
}

function stopArrivals(services, now) {
  return (services ?? [])
    .flatMap((service) => arrivals(service).map(({ bus, time }) => ({ service: service.ServiceNo, operatorCode: service.Operator || null, load: bus.Load || null, time })))
    .filter(({ time }) => time >= now - DEPARTED_AFTER && time - now <= STOP_WINDOW)
    .sort((a, b) => a.time - b.time)
    .slice(0, STOP_BUSES);
}

function stopState(list) {
  return {
    arrivals: list.map(({ service, operatorCode, load, time }) => ({
      service,
      ...(operatorCode ? { operatorCode } : {}),
      ...(load ? { load } : {}),
      time: appleDate(time),
    })),
  };
}

function storedArrivals(last) {
  return Object.values(last ?? {}).map(({ service, operatorCode, load, time }) => ({ service, operatorCode: operatorCode ?? null, load: load ?? null, time }));
}

function nextStop(registration, services, now) {
  const { createdAt, expires, lastPushAt } = registration;
  const last = registration.last != null ? storedArrivals(registration.last) : lastPushAt != null ? [] : null;
  if (registration.replaced || now >= expires || now - createdAt > MAX_LIFETIME) {
    return { action: "end", contentState: stopState(last ?? []), dismissalDate: now };
  }

  const list = stopArrivals(services, now);
  if (list.length === 0 && last?.length && now - (lastPushAt ?? 0) < BLANK_TOLERANCE) {
    return { action: "none", nextPollAt: null };
  }

  const first = list[0];
  const watchSpan = registration.alertToken && Number.isInteger(registration.alertWindow)
    ? Math.max(FAR, leadWindow(registration.alertWindow) + 120_000)
    : FAR;
  const poll = first ? (first.time - now > watchSpan ? now + FAR_POLL : now) : now + FAR_POLL;
  const changed = !last
    || last.length !== list.length
    || list.some((entry, i) => entry.service !== last[i].service
      || entry.operatorCode !== last[i].operatorCode
      || entry.load !== last[i].load
      || Math.abs(entry.time - last[i].time) >= STOP_SHIFT);
  const due = now - (lastPushAt ?? 0) >= REPUSH_EVERY;
  const shownChanged = (count) => last != null && lastPushAt != null
    && list.slice(0, count).some((entry, i) => last[i] != null
      && minutesAway(entry.time, now) >= 0
      && minutesAway(entry.time, now) !== minutesAway(last[i].time, lastPushAt));
  const ticked = shownChanged(2);
  const reached = first != null && lastPushAt != null && lastPushAt < first.time && now >= first.time;
  const urgent = !last || lastPushAt == null || reached || shownChanged(1) || first?.service !== last[0]?.service;

  return {
    action: changed || due || ticked || reached ? "update" : "none",
    urgent,
    nextPollAt: poll,
    last: list,
    contentState: stopState(list),
    staleDate: staleDate(now),
  };
}

function stopArrivalAlert(registration, services, now) {
  const kept = registration.stopAlerts ?? null;
  if (!registration.alertToken || !Number.isInteger(registration.alertWindow) || registration.alertWindow < 1) {
    return { stopAlerts: kept, fire: null, changed: false };
  }

  const cutoff = leadWindow(registration.alertWindow);
  const incoming = [];
  for (const service of services ?? []) {
    const serviceNo = service?.ServiceNo;
    if (typeof serviceNo !== "string" || !SERVICE_NO.test(serviceNo)) continue;
    const list = arrivals(service).filter(({ time }) => time >= now - DEPARTED_AFTER);
    const first = list[0];
    if (!first || first.time - now >= cutoff) continue;
    incoming.push({
      service: serviceNo,
      operator: service.Operator || null,
      bus: first.bus,
      time: first.time,
    });
  }
  incoming.sort((a, b) => a.time - b.time || a.service.localeCompare(b.service));
  const picked = incoming.slice(0, STOP_ALERT_BUSES);
  const pickedByService = Object.fromEntries(picked.map((item) => [item.service, item]));

  const count = kept?.count ?? 0;
  const prevSeen = kept?.seen && typeof kept.seen === "object" ? kept.seen : {};
  const liveSeen = {};
  for (const [serviceNo, entry] of Object.entries(prevSeen)) {
    if (!entry || !Number.isFinite(entry.eta)) continue;
    if (entry.eta < now - DEPARTED_AFTER) continue;
    if (!pickedByService[serviceNo] && now - (entry.at ?? 0) > STOP_ALERT_HOLD) continue;
    liveSeen[serviceNo] = entry;
  }

  const isNew = (item) => {
    const prev = liveSeen[item.service];
    if (!prev) return true;
    return item.time > prev.eta + STOP_ALERT_ROLLOVER && prev.eta <= now + ROLLOVER_GAP;
  };
  const hasNew = picked.some(isNew);

  const nextSeen = { ...liveSeen };
  for (const item of picked) {
    nextSeen[item.service] = { eta: item.time, at: now };
  }

  let nextCount = count;
  let fire = null;
  if (picked.length > 0 && hasNew && count < STOP_ALERT_LIMIT) {
    nextCount = count + 1;
    const routes = registration.routeStopsByService ?? {};
    const buses = picked.map((item) => {
      const away = routes[item.service]
        ? stopsAway(coordinate(item.bus?.Latitude, item.bus?.Longitude), routes[item.service], { etaSeconds: Math.max(0, (item.time - now) / 1000) })
        : null;
      return {
        service: item.service,
        operator: item.operator,
        bus: item.bus,
        time: item.time,
        ...(away != null ? { stopsAway: away } : {}),
      };
    });
    fire = { n: nextCount, window: registration.alertWindow, buses };
  }

  const prevKeys = Object.keys(prevSeen).sort();
  const nextKeys = Object.keys(nextSeen).sort();
  const keysChanged = prevKeys.length !== nextKeys.length || prevKeys.some((key, index) => key !== nextKeys[index]);
  const shifted = !keysChanged && nextKeys.some((key) => {
    const prev = prevSeen[key];
    const next = nextSeen[key];
    return Math.abs((prev?.eta ?? 0) - next.eta) >= STOP_ALERT_SHIFT
      || (pickedByService[key] && now - (prev?.at ?? 0) >= 60_000);
  });
  const changed = fire != null || kept == null || kept.count !== nextCount || keysChanged || shifted;
  const stopAlerts = Object.keys(nextSeen).length ? { count: nextCount, seen: nextSeen } : { count: nextCount };
  return { stopAlerts, fire, changed };
}

module.exports = { arrivals, BUSES_SERVED, isNewBus, next, nextStop, arrivalAlert, stopArrivalAlert, alertLeadsFor, MAX_LEAD, MAX_LEADS, ALERT_LIMIT, STOP_ALERT_LIMIT, contentState, appleDate, staleDate, REFERENCE_EPOCH, FAR_POLL };
