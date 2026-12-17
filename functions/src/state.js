const { coordinate } = require("./geo");
const { stopsAway } = require("./stopsAway");

const REFERENCE_EPOCH = 978307200;

const ARRIVED_WINDOW = 60_000;
const LINGERING = 120_000;
const STALE_AFTER = 180_000;
const STALE_MARGIN = 30_000;
const OUTAGE_LIMIT = 5 * 60_000;
const SHOWN_AFTER_DUE = 60_000;
const MAX_LIFETIME = 30 * 60_000;
const REPUSH_EVERY = 120_000;
const STOP_PUSH_GAP = 60_000;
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
const STOP_ALERT_SHIFT = 30_000;
const STOP_ALERT_GONE = 300_000;
const STOP_ALERT_FRESH = 180_000;
const STOP_ALERT_PER_SERVICE = 3;
const STOP_ALERT_TRACKED = 40;
const STOP_ALERT_GAP = 120_000;
const SERVICE_NO = /^[0-9A-Za-z]{1,5}$/;
const ARRIVING = 60_000;
const MAX_LEAD = 20;
const MAX_LEADS = 3;
const isLead = (lead) => Number.isInteger(lead) && lead >= 0 && lead <= MAX_LEAD;
const STOP_LEAD = 100;
const MAX_STOP_LEAD = 5;
const isStopLead = (lead) => Number.isInteger(lead) && lead > STOP_LEAD && lead <= STOP_LEAD + MAX_STOP_LEAD;
const STOP_LEAD_FALLBACK = 90_000;
const FOLLOW = 120_000;

function staleDate(now) {
  return now + STALE_AFTER;
}

function nearlyStale(registration, now) {
  return now - (registration.lastPushAt ?? registration.createdAt ?? now) >= STALE_AFTER - STALE_MARGIN;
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

function visitOf(bus) {
  const visit = Number.parseInt(bus?.VisitNumber, 10);
  return Number.isInteger(visit) && visit >= 1 ? visit : 1;
}

function arrivals(service, visit = null) {
  return [service?.NextBus, service?.NextBus2, service?.NextBus3]
    .filter((bus) => bus && bus.EstimatedArrival)
    .filter((bus) => visit == null || visitOf(bus) === visit)
    .map((bus) => ({ bus, time: Date.parse(bus.EstimatedArrival) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time);
}

function mergedService(services, serviceNo) {
  const entries = (services ?? []).filter((service) => service?.ServiceNo === serviceNo);
  if (entries.length <= 1) return entries[0];
  const seen = new Set();
  const merged = entries
    .flatMap((entry) => arrivals(entry).map((item) => ({ ...item, operator: entry.Operator || null })))
    .sort((a, b) => a.time - b.time)
    .filter(({ bus, time }) => {
      const key = [time, bus.Latitude, bus.Longitude, bus.VisitNumber, bus.Type, bus.Load].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    ServiceNo: serviceNo,
    Operator: merged[0]?.operator || entries.find((entry) => entry.Operator)?.Operator || "",
    NextBus: merged[0]?.bus,
    NextBus2: merged[1]?.bus,
    NextBus3: merged[2]?.bus,
  };
}

function isNewBus({ previous, following, chosen, now }) {
  const gap = chosen - previous;
  if (!(gap > ROLLOVER_GAP)) return false;
  if (following != null) {
    return previous <= now + ROLLOVER_GAP && Math.abs(chosen - following) <= ROLLOVER_GAP;
  }
  return previous < now - DEPARTED_AFTER && gap > ROLLOVER_APART;
}

function contentState({ arrival, following, third, stopsAway: away, load, vehicle, since, hasArrived }) {
  const state = { since: appleDate(since), hasArrived };
  if (arrival != null) state.arrival = appleDate(arrival);
  if (following != null) state.following = appleDate(following);
  if (third != null) state.third = appleDate(third);
  if (Number.isInteger(away) && away >= 0) state.stopsAway = away;
  if (load) state.load = load;
  if (vehicle) state.vehicle = vehicle;
  return state;
}

function polledNearArrival(registration, now) {
  const polled = registration.last != null && registration.last.blank !== true;
  return polled && registration.tracked - now < ARRIVED_WINDOW;
}

function arrivedEnd(registration, now) {
  const last = registration.last ?? {};
  return {
    action: "end",
    tracked: registration.tracked,
    contentState: contentState({ load: last.load, vehicle: last.vehicle, arrival: registration.tracked, since: registration.since, hasArrived: true }),
    dismissalDate: now + LINGERING,
  };
}

function vanishedBus(registration, now) {
  if (registration.token != null && registration.last?.blank === true && nearlyStale(registration, now)) {
    return {
      action: "end",
      tracked: registration.tracked,
      contentState: contentState({ since: registration.since, hasArrived: false }),
      dismissalDate: now,
    };
  }
  if (registration.token == null || registration.last?.blank === true) return { action: "none" };
  return {
    action: "update",
    urgent: true,
    tracked: registration.tracked,
    following: null,
    served: registration.served ?? 0,
    last: { blank: true },
    contentState: contentState({ since: registration.since, hasArrived: false }),
    staleDate: staleDate(now),
  };
}

function busOver(registration, now) {
  return registration.replaced || now - registration.createdAt > MAX_LIFETIME || registration.tracked < now - 10 * 60_000;
}

function stopOver(registration, now) {
  return registration.replaced || now >= registration.expires || now - registration.createdAt > MAX_LIFETIME;
}

function endedWithoutData(registration, now) {
  if (registration.kind === "stop") {
    return stopOver(registration, now) ? { action: "end", contentState: stopState([]), dismissalDate: now } : null;
  }
  if (!busOver(registration, now)) return null;
  return {
    action: "end",
    tracked: registration.tracked,
    contentState: contentState({ since: registration.since, hasArrived: false }),
    dismissalDate: now,
  };
}

function withoutData(registration, now) {
  const over = endedWithoutData(registration, now);
  if (over) return over;
  const failingSince = registration.failingSince ?? now;
  const quit = registration.kind === "stop"
    ? { action: "end", contentState: stopState([]), dismissalDate: now }
    : { action: "end", tracked: registration.tracked, contentState: contentState({ since: registration.since, hasArrived: false }), dismissalDate: now };
  if (now - failingSince >= OUTAGE_LIMIT) return quit;
  if (!nearlyStale(registration, now)) return { action: "none", failingSince };

  if (registration.kind === "stop") {
    const kept = storedArrivals(registration.last).filter(({ time }) => time >= now - DEPARTED_AFTER && time - now <= STOP_WINDOW);
    if (kept.length === 0) return quit;
    return { action: "update", urgent: true, failingSince, last: kept, contentState: stopState(kept), staleDate: staleDate(now) };
  }

  const last = registration.last;
  if (!last || last.blank === true || last.arrival == null || last.arrival < now - SHOWN_AFTER_DUE) return quit;
  return {
    action: "update",
    urgent: true,
    failingSince,
    tracked: registration.tracked,
    following: registration.trackedFollowing ?? null,
    served: registration.served ?? 0,
    last,
    contentState: contentState({ arrival: last.arrival, following: last.following, third: last.third, load: last.load, vehicle: last.vehicle, since: Math.min(registration.since, last.arrival), hasArrived: false }),
    staleDate: staleDate(now),
  };
}

function next(registration, service, now) {
  const { tracked, since } = registration;

  if (busOver(registration, now)) {
    const last = registration.last ?? {};
    return {
      action: "end",
      tracked,
      contentState: contentState({ ...last, since, hasArrived: false }),
      dismissalDate: now,
    };
  }

  const list = arrivals(service, registration.visit ?? null).filter(({ time }) => time >= now - DEPARTED_AFTER);
  if (list.length === 0) {
    return polledNearArrival(registration, now) ? arrivedEnd(registration, now) : vanishedBus(registration, now);
  }

  const [chosen, after, third] = list;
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
        following: (rolled ? chosen : after)?.time ?? null,
        third: (rolled ? after : third)?.time ?? null,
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
        third: third?.time ?? null,
        load: chosen.bus.Load || null,
        vehicle: chosen.bus.Type || null,
        since: Math.min(since, chosen.time),
        hasArrived: true,
      }),
      dismissalDate: now + LINGERING,
    };
  }
  const away = registration.liveStops === true && registration.routeStops
    ? stopsAway(coordinate(chosen.bus.Latitude, chosen.bus.Longitude), registration.routeStops, { etaSeconds: Math.max(0, (chosen.time - now) / 1000) })
    : null;
  const snapshot = {
    arrival: chosen.time,
    following: after?.time ?? null,
    third: third?.time ?? null,
    stopsAway: away,
    load: chosen.bus.Load || null,
    vehicle: chosen.bus.Type || null,
  };
  const last = registration.last && registration.last.blank !== true ? {
    arrival: registration.last.arrival,
    following: registration.last.following ?? null,
    third: registration.last.third ?? null,
    stopsAway: registration.last.stopsAway ?? null,
    load: registration.last.load ?? null,
    vehicle: registration.last.vehicle ?? null,
  } : null;
  const changed = !last
    || Math.abs(last.arrival - snapshot.arrival) >= SHIFT_THRESHOLD
    || (last.following === null) !== (snapshot.following === null)
    || (snapshot.following !== null && Math.abs(last.following - snapshot.following) >= 30_000)
    || (last.third === null) !== (snapshot.third === null)
    || (snapshot.third !== null && Math.abs(last.third - snapshot.third) >= 30_000)
    || last.stopsAway !== snapshot.stopsAway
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
  const minutes = Array.isArray(registration.alertLeads)
    ? [...new Set(registration.alertLeads.filter(isLead))]
    : [];
  const stops = Array.isArray(registration.alertStopLeads)
    ? [...new Set(registration.alertStopLeads.map((count) => STOP_LEAD + count).filter(isStopLead))]
    : [];
  const chosen = [...minutes, ...stops].sort((a, b) => leadWindow(b) - leadWindow(a) || b - a).slice(0, MAX_LEADS);
  if (chosen.length) return chosen;
  return registration.alertSoon === true ? [2, 0] : [0];
}

function leadWindow(lead) {
  if (isStopLead(lead)) return ((lead - STOP_LEAD) * 2 + 1) * 60_000;
  return (lead + 1) * 60_000;
}

function leadDue(lead, follow, now, away) {
  if (!isStopLead(lead)) return follow - now < leadWindow(lead);
  if (away != null) return away <= lead - STOP_LEAD;
  return follow - now < (lead - STOP_LEAD) * STOP_LEAD_FALLBACK;
}

function arrivalAlert(registration, service, now) {
  const kept = registration.alerts ?? null;
  if (!registration.alertToken) return { alerts: kept, fire: null, changed: false };

  const leads = alertLeadsFor(registration);
  const list = arrivals(service, registration.visit ?? null).filter(({ time }) => time >= now - DEPARTED_AFTER);
  const before = kept ?? { count: 0, follow: null };
  let follow = before.follow ?? null;
  let pending = Array.isArray(before.pending) ? before.pending.filter((lead) => leads.includes(lead)) : [];
  let after = Number.isFinite(before.after) ? before.after : null;

  if (follow != null && after != null && !list.some(({ time }) => Math.abs(time - follow) <= FOLLOW)) {
    const slipped = list.find(({ time }) => time > follow && time < after - ROLLOVER_GAP);
    if (slipped) follow = slipped.time;
  }

  if (follow != null && now > follow + DEPARTED_AFTER) {
    follow = null;
    pending = [];
    after = null;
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

  if (follow == null && first && first.time - now < Math.max(...leads.map(leadWindow))) {
    const open = kept == null ? leads.filter((lead) => first.time >= registration.since + leadWindow(lead)) : leads;
    if (open.length === 0) {
      follow = first.time;
    } else if (count < alertLimitFor(registration)) {
      count += 1;
      follow = first.time;
      followed = first;
      pending = open;
      after = null;
    }
  }

  if (followed && pending.length) {
    const away = registration.routeStops
      ? stopsAway(coordinate(followed.bus?.Latitude, followed.bus?.Longitude), registration.routeStops, { etaSeconds: Math.max(0, (follow - now) / 1000) })
      : null;
    const due = pending.filter((lead) => leadDue(lead, follow, now, away));
    if (due.length) {
      const lead = due.reduce((best, value) => (leadWindow(value) < leadWindow(best) ? value : best));
      pending = pending.filter((value) => !due.includes(value));
      const next = list.filter(({ time }) => time > follow + DEPARTED_AFTER).slice(0, 2).map(({ time }) => time);
      if (Number.isFinite(next[0])) after = next[0];
      fire = { bus: followed.bus, time: follow, n: count, stage: lead === 0 ? "arr" : "soon", lead, next, ...(away != null ? { stopsAway: away } : {}) };
    }
  }

  const alerts = { count, follow, ...(pending.length ? { pending } : {}), ...(after != null && follow != null ? { after } : {}) };
  const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  const changed = kept == null || kept.count !== count || (kept.follow ?? null) !== follow || !same(Array.isArray(kept.pending) ? kept.pending : [], pending) || (kept.after ?? null) !== (alerts.after ?? null);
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
  const { lastPushAt } = registration;
  const last = registration.last != null ? storedArrivals(registration.last) : lastPushAt != null ? [] : null;
  if (stopOver(registration, now)) {
    return { action: "end", contentState: stopState(last ?? []), dismissalDate: now };
  }

  const list = stopArrivals(services, now);
  if (list.length === 0) {
    const blankSince = registration.blankSince ?? now;
    if (now - blankSince < BLANK_TOLERANCE && !nearlyStale(registration, now)) {
      return { action: "none", nextPollAt: null, blankSince };
    }
    return { action: "end", contentState: stopState([]), dismissalDate: now };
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
  const quiet = lastPushAt != null && now - lastPushAt < STOP_PUSH_GAP;

  return {
    action: urgent || due || ((changed || ticked) && !quiet) ? "update" : "none",
    urgent,
    nextPollAt: poll,
    blankSince: null,
    last: list,
    contentState: stopState(list),
    staleDate: staleDate(now),
  };
}

function seenEntries(raw) {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray(raw) ? raw : Number.isFinite(raw.eta) ? [raw] : Object.values(raw);
  return list
    .filter((entry) => entry && Number.isFinite(entry.eta))
    .map((entry) => ({
      eta: entry.eta,
      ...(Number.isFinite(entry.next) ? { next: entry.next } : {}),
      at: Number.isFinite(entry.at) ? entry.at : 0,
    }))
    .sort((a, b) => a.eta - b.eta);
}

function isNewStopBus(entry, time, following, now) {
  if (!(time - entry.eta > ROLLOVER_GAP)) return false;
  if (entry.next != null && now - entry.at <= STOP_ALERT_FRESH) {
    if (Math.abs(time - entry.next) <= ROLLOVER_GAP) return true;
    if (entry.eta >= now - DEPARTED_AFTER) return false;
    if (following != null && Math.abs(following - entry.next) <= ROLLOVER_GAP) return false;
  }
  return isNewBus({ previous: entry.eta, following: null, chosen: time, now });
}

function sameSeenEntry(a, b) {
  return Math.abs(a.eta - b.eta) < STOP_ALERT_SHIFT
    && (a.next == null) === (b.next == null)
    && (a.next == null || Math.abs(a.next - b.next) < STOP_ALERT_SHIFT)
    && b.at - a.at < 60_000;
}

function stopArrivalAlert(registration, services, now) {
  const kept = registration.stopAlerts ?? null;
  if (!registration.alertToken || !Number.isInteger(registration.alertWindow) || registration.alertWindow < 1) {
    return { stopAlerts: kept, fire: null, changed: false };
  }

  const cutoff = leadWindow(registration.alertWindow);
  const current = new Map();
  const serviceNos = new Set((services ?? []).map((entry) => entry?.ServiceNo));
  for (const serviceNo of serviceNos) {
    if (typeof serviceNo !== "string" || !SERVICE_NO.test(serviceNo)) continue;
    const service = mergedService(services, serviceNo);
    const list = arrivals(service).filter(({ time }) => time >= now - DEPARTED_AFTER);
    if (!list[0]) continue;
    current.set(serviceNo, {
      service: serviceNo,
      operator: service.Operator || null,
      bus: list[0].bus,
      time: list[0].time,
      following: list[1]?.time ?? null,
    });
  }
  const incoming = [...current.values()]
    .filter((item) => item.time - now < cutoff)
    .sort((a, b) => a.time - b.time || a.service.localeCompare(b.service));
  const picked = incoming.slice(0, STOP_ALERT_BUSES);
  const pickedServices = new Set(picked.map((item) => item.service));

  const count = kept?.count ?? 0;
  const prevSeen = kept?.seen && typeof kept.seen === "object" ? kept.seen : {};
  const tracked = {};
  for (const [serviceNo, raw] of Object.entries(prevSeen)) {
    const entries = seenEntries(raw).filter((entry) => entry.eta >= now - STOP_ALERT_GONE);
    if (entries.length) tracked[serviceNo] = entries;
  }

  for (const item of current.values()) {
    const entries = tracked[item.service] ?? [];
    const nearest = entries.reduce((best, entry) => (best == null || Math.abs(entry.eta - item.time) < Math.abs(best.eta - item.time) ? entry : best), null);
    item.isNew = nearest == null || isNewStopBus(nearest, item.time, item.following, now);
    if (nearest == null) continue;
    if (!item.isNew) {
      nearest.eta = item.time;
      if (item.following != null) nearest.next = item.following;
      else delete nearest.next;
      nearest.at = now;
    } else if (!pickedServices.has(item.service)) {
      nearest.next = item.time;
      nearest.at = now;
    }
  }

  let nextCount = count;
  let fire = null;
  const lastAt = Number.isFinite(kept?.at) ? kept.at : null;
  const cooling = lastAt != null && now - lastAt < STOP_ALERT_GAP && count < STOP_ALERT_LIMIT;
  if (picked.length > 0 && picked.some((item) => item.isNew) && count < STOP_ALERT_LIMIT && !cooling) {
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
  for (const item of picked) {
    if (!item.isNew || cooling) continue;
    tracked[item.service] = [...(tracked[item.service] ?? []), {
      eta: item.time,
      ...(item.following != null ? { next: item.following } : {}),
      at: now,
    }];
  }

  const flat = Object.entries(tracked).flatMap(([serviceNo, entries]) => entries
    .sort((a, b) => b.eta - a.eta)
    .slice(0, STOP_ALERT_PER_SERVICE)
    .map((entry) => ({ serviceNo, entry })));
  flat.sort((a, b) => b.entry.at - a.entry.at || a.serviceNo.localeCompare(b.serviceNo));
  const nextSeen = {};
  for (const { serviceNo, entry } of flat.slice(0, STOP_ALERT_TRACKED)) {
    (nextSeen[serviceNo] ??= []).push(entry);
  }
  for (const entries of Object.values(nextSeen)) entries.sort((a, b) => a.eta - b.eta);

  const prevKeys = Object.keys(prevSeen).sort();
  const nextKeys = Object.keys(nextSeen).sort();
  const shape = prevKeys.length !== nextKeys.length || prevKeys.some((key, index) => key !== nextKeys[index]);
  const moved = !shape && nextKeys.some((key) => {
    const before = seenEntries(prevSeen[key]);
    const after = nextSeen[key];
    return before.length !== after.length || after.some((entry, index) => !sameSeenEntry(before[index], entry));
  });
  const at = fire != null ? now : lastAt;
  const changed = fire != null || kept == null || kept.count !== nextCount || shape || moved;
  const stopAlerts = { count: nextCount, ...(nextKeys.length ? { seen: nextSeen } : {}), ...(at != null ? { at } : {}) };
  return { stopAlerts, fire, changed };
}

module.exports = { arrivals, mergedService, endedWithoutData, withoutData, OUTAGE_LIMIT, nearlyStale, STALE_AFTER, STALE_MARGIN, BLANK_TOLERANCE, BUSES_SERVED, isNewBus, next, nextStop, arrivalAlert, stopArrivalAlert, alertLeadsFor, MAX_LEAD, MAX_LEADS, ALERT_LIMIT, STOP_ALERT_LIMIT, contentState, appleDate, staleDate, REFERENCE_EPOCH, FAR_POLL };
