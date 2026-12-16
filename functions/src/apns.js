const crypto = require("node:crypto");
const http2 = require("node:http2");
const { coordinate } = require("./geo");

const HOSTS = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

const TOKEN_LIFETIME = 30 * 60;
const signed = {};

class APNs {
  constructor({ key, keyId, teamId, topic }) {
    this.key = key;
    this.keyId = keyId;
    this.teamId = teamId;
    this.topic = topic;
    this.alertTopic = topic.replace(/\.push-type\.liveactivity$/, "");
    this.watchTopic = `${this.alertTopic}.watchkitapp`;
    this.sessions = {};
  }

  token(now = Date.now()) {
    const issued = Math.floor(now / 1000 / TOKEN_LIFETIME) * TOKEN_LIFETIME;
    const cacheKey = `${this.teamId}.${this.keyId}`;
    const cached = signed[cacheKey];
    if (cached && cached.issued === issued) return cached.jwt;
    const header = base64url(JSON.stringify({ alg: "ES256", kid: this.keyId }));
    const claims = base64url(JSON.stringify({ iss: this.teamId, iat: issued }));
    const signature = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
      key: this.key,
      dsaEncoding: "ieee-p1363",
    });
    signed[cacheKey] = { issued, jwt: `${header}.${claims}.${base64url(signature)}` };
    return signed[cacheKey].jwt;
  }

  session(environment) {
    const existing = this.sessions[environment];
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(HOSTS[environment]);
    session.on("error", () => session.destroy());
    this.sessions[environment] = session;
    return session;
  }

  send({ token, environment, payload, priority, pushType = "liveactivity", headers, watch = false, timeout }) {
    const body = JSON.stringify(payload);
    return new Promise((resolve) => {
      const request = this.session(environment).request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${this.token()}`,
        "apns-topic": watch ? this.watchTopic : pushType === "alert" ? this.alertTopic : this.topic,
        "apns-push-type": pushType,
        "apns-priority": String(priority),
        "content-type": "application/json",
        ...headers,
      });
      let status = 0;
      let data = "";
      request.setEncoding("utf8");
      request.on("response", (headers) => {
        status = headers[":status"];
      });
      request.on("data", (chunk) => {
        data += chunk;
      });
      request.on("end", () => {
        let reason = null;
        try {
          reason = data ? JSON.parse(data).reason : null;
        } catch {}
        resolve({ status, reason });
      });
      request.on("error", (error) => resolve({ status: 0, reason: error.message }));
      if (timeout) {
        request.setTimeout(timeout, () => {
          request.close(http2.constants.NGHTTP2_CANCEL);
          resolve({ status: 0, reason: "timeout" });
        });
      }
      request.end(body);
    });
  }

  close() {
    Object.values(this.sessions).forEach((session) => session.close());
    this.sessions = {};
  }
}

class RecordingAPNs {
  constructor(record) {
    this.record = record;
  }

  async send(push) {
    await this.record(push);
    return { status: 200, reason: null };
  }

  close() {}
}

function payloadFor(result, now) {
  const aps = {
    timestamp: Math.floor(now / 1000),
    event: result.action,
    "content-state": result.contentState,
  };
  if (result.staleDate) aps["stale-date"] = Math.floor(result.staleDate / 1000);
  if (result.dismissalDate) aps["dismissal-date"] = Math.floor(result.dismissalDate / 1000);
  return { aps };
}

const ALERT_LIFETIME = 180;

function arrivalPayload({ registration, id, fire, operator, now }) {
  const { service, stopCode } = registration;
  const stopName = registration.stopName || null;
  const bus = fire.bus ?? {};
  const position = coordinate(bus.Latitude, bus.Longitude);
  const visit = Number.parseInt(bus.VisitNumber, 10);
  const arrival = {
    id,
    service,
    stopCode,
    eta: Math.round(fire.time / 1000),
    ...(position ?? {}),
    operator: operator || null,
    load: bus.Load || null,
    type: bus.Type || null,
    visit: Number.isFinite(visit) ? visit : null,
    destination: /^\d{5}$/.test(bus.DestinationCode ?? "") ? bus.DestinationCode : null,
    n: fire.n,
    stage: fire.stage === "soon" ? "soon" : "arr",
    ...(Number.isInteger(fire.stopsAway) && fire.stopsAway > 0 ? { stopsAway: fire.stopsAway } : {}),
  };
  const soon = fire.stage === "soon";
  const minutes = String(Math.max(1, Math.floor((fire.time - (now ?? fire.time)) / 60_000)));
  arrival.lead = soon ? Number(fire.lead ?? 0) : 0;
  const at = now ?? fire.time;
  const after = registration.alertNext === true && Array.isArray(fire.next)
    ? [...new Set(fire.next.filter(Number.isFinite).map((time) => Math.max(1, Math.floor((time - at) / 60_000))))].filter((value) => value > Number(minutes) || !soon).slice(0, 2)
    : [];
  const away = registration.alertStops === true && Number.isInteger(fire.stopsAway) && fire.stopsAway > 0 ? fire.stopsAway : null;
  let body;
  if (away === 1) {
    body = after.length
      ? { "loc-key": `${stopName ? "ArrivalAlertBodyStop1Next" : "ArrivalAlertBodyCodeStop1Next"}${after.length}`, "loc-args": [stopName ?? stopCode, ...after.map(String)] }
      : { "loc-key": stopName ? "ArrivalAlertBodyStop1" : "ArrivalAlertBodyCodeStop1", "loc-args": [stopName ?? stopCode] };
  } else if (away != null) {
    body = after.length
      ? { "loc-key": `${stopName ? "ArrivalAlertBodyStopsNext" : "ArrivalAlertBodyCodeStopsNext"}${after.length}`, "loc-args": [String(away), stopName ?? stopCode, ...after.map(String)] }
      : { "loc-key": stopName ? "ArrivalAlertBodyStops" : "ArrivalAlertBodyCodeStops", "loc-args": [String(away), stopName ?? stopCode] };
  } else {
    body = after.length
      ? { "loc-key": `${stopName ? "ArrivalAlertBodyNext" : "ArrivalAlertBodyCodeNext"}${after.length}`, "loc-args": [stopName ?? stopCode, ...after.map(String)] }
      : { "loc-key": stopName ? "ArrivalAlertBody" : "ArrivalAlertBodyCode", "loc-args": [stopName ?? stopCode] };
  }
  const walk = soon && Number.isInteger(registration.alertWalk) && registration.alertLeave === arrival.lead ? String(registration.alertWalk) : null;
  if (walk) {
    arrival.leave = true;
    arrival.walk = registration.alertWalk;
  }
  const heading = walk
    ? { "title-loc-key": "ArrivalLeaveTitle", "title-loc-args": [service] }
    : { "title-loc-key": soon ? "ArrivalSoonTitle" : "ArrivalAlertTitle", "title-loc-args": soon ? [service, minutes] : [service] };
  const lines = walk
    ? { "loc-key": `ArrivalLeaveBodyNext${after.length ? 2 : 1}`, "loc-args": [walk, stopName ?? stopCode, minutes, ...after.slice(0, 1).map(String)] }
    : body;
  return {
    aps: {
      alert: {
        ...heading,
        ...lines,
      },
      sound: "default",
      category: "BUS_ARRIVING",
      "mutable-content": 1,
      "thread-id": `arrival-${id}`,
      "interruption-level": "time-sensitive",
    },
    arrival,
  };
}

function arrivalHeaders({ id, fire, now }) {
  const digest = crypto.createHash("sha256").update(id).digest("hex").slice(0, 16);
  return {
    "apns-expiration": String(fire.stage === "soon" ? Math.min(Math.floor(now / 1000) + ALERT_LIFETIME, Math.max(Math.ceil(fire.time / 1000), Math.floor(now / 1000) + 30)) : Math.floor(now / 1000) + ALERT_LIFETIME),
    "apns-collapse-id": `${fire.stage === "soon" ? `soon${Number(fire.lead ?? 0)}` : "arr"}-${digest}-${fire.n}`,
  };
}

const STOP_BODY_NAMED = 4;
const ARRIVING_WITHIN = 60_000;

function stopMinutes(time, at) {
  return String(Math.max(1, Math.floor((time - at) / 60_000)));
}

function stopMinutesText(time, at) {
  return `${stopMinutes(time, at)} min`;
}

function joinNames(names) {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function withMore(names, more) {
  return joinNames(more > 0 ? [...names, `${more} more`] : names);
}

function stopBody(items, at) {
  const sorted = [...items].sort((a, b) => a.time - b.time);
  const due = sorted.filter((item) => item.time - at < ARRIVING_WITHIN);
  const later = sorted.filter((item) => item.time - at >= ARRIVING_WITHIN);
  let lead;
  let slots = STOP_BODY_NAMED;
  if (due.length >= 2) {
    const names = due.slice(0, STOP_BODY_NAMED).map((item) => item.service);
    slots -= names.length;
    lead = `Buses ${withMore(names, due.length - names.length)} are arriving now.`;
  } else if (due.length === 1) {
    slots -= 1;
    lead = `Bus ${due[0].service} is arriving now.`;
  } else {
    slots -= 1;
    lead = `Bus ${later[0].service} arrives in ${stopMinutesText(later[0].time, at)}.`;
    later.shift();
  }
  if (later.length === 0) return lead;
  const named = later.slice(0, slots).map((item) => `${item.service} in ${stopMinutesText(item.time, at)}`);
  return `${lead} Then ${withMore(named, later.length - named.length)}.`;
}

function stopBodyParts(items, at) {
  const sorted = [...items].sort((a, b) => a.time - b.time);
  const due = sorted.filter((item) => item.time - at < ARRIVING_WITHIN);
  const later = sorted.filter((item) => item.time - at >= ARRIVING_WITHIN);
  let lead;
  let slots = STOP_BODY_NAMED;
  if (due.length >= 2) {
    const names = due.slice(0, STOP_BODY_NAMED).map((item) => item.service);
    slots -= names.length;
    const more = due.length - names.length;
    lead = more > 0
      ? { key: "StopAlertNow4More", args: [...names, String(more)] }
      : { key: `StopAlertNow${names.length}`, args: names };
  } else if (due.length === 1) {
    slots -= 1;
    lead = { key: "StopAlertNow1", args: [due[0].service] };
  } else {
    slots -= 1;
    lead = { key: "StopAlertArrivesIn", args: [later[0].service, stopMinutes(later[0].time, at)] };
    later.shift();
  }
  if (later.length === 0) return { lead, tail: null };
  const named = later.slice(0, slots);
  const more = later.length - named.length;
  const args = named.flatMap((item) => [item.service, stopMinutes(item.time, at)]);
  if (more > 0) args.push(String(more));
  const key = named.length === 0 ? "StopAlertThenMore" : `StopAlertThen${named.length}${more > 0 ? "More" : ""}`;
  return { lead, tail: { key, args } };
}

function stopAlertText(items, at) {
  const { lead, tail } = stopBodyParts(items, at);
  return tail
    ? { "subtitle-loc-key": lead.key, "subtitle-loc-args": lead.args, "loc-key": tail.key, "loc-args": tail.args }
    : { "loc-key": lead.key, "loc-args": lead.args };
}

function stopArrivalPayload({ registration, id, fire, now }) {
  const { stopCode } = registration;
  const stopName = registration.stopName || null;
  const at = now ?? Date.now();
  const buses = (fire.buses ?? []).map((item) => {
    const bus = item.bus ?? {};
    const position = coordinate(bus.Latitude, bus.Longitude);
    const visit = Number.parseInt(bus.VisitNumber, 10);
    return {
      service: item.service,
      eta: Math.round(item.time / 1000),
      ...(position ? { lat: Math.round(position.lat * 1e5) / 1e5, lng: Math.round(position.lng * 1e5) / 1e5 } : {}),
      operator: item.operator || null,
      load: bus.Load || null,
      type: bus.Type || null,
      visit: Number.isFinite(visit) ? visit : null,
      destination: /^\d{5}$/.test(bus.DestinationCode ?? "") ? bus.DestinationCode : null,
      ...(Number.isInteger(item.stopsAway) && item.stopsAway > 0 ? { stopsAway: item.stopsAway } : {}),
    };
  });

  const keyed = registration.alertKeys === true;
  const title = keyed
    ? (stopName ? { title: stopName } : { "title-loc-key": "StopAlertTitleCode", "title-loc-args": [stopCode] })
    : { title: stopName ?? `Stop ${stopCode}` };
  const text = keyed ? stopAlertText(fire.buses, at) : { body: stopBody(fire.buses, at) };

  return {
    aps: {
      alert: { ...title, ...text },
      sound: "default",
      ...(keyed ? { "mutable-content": 1 } : {}),
      category: "STOP_ARRIVING",
      "thread-id": `stop-arrival-${id}`,
    },
    arrival: {
      kind: "stop",
      id,
      stopCode,
      ...(stopName ? { stopName } : {}),
      window: fire.window,
      n: fire.n,
      buses,
    },
  };
}

function stopArrivalHeaders({ id, now }) {
  const digest = crypto.createHash("sha256").update(id).digest("hex").slice(0, 16);
  return {
    "apns-expiration": String(Math.floor(now / 1000) + ALERT_LIFETIME),
    "apns-collapse-id": `stop-arr-${digest}`,
  };
}

function isGone({ status, reason }) {
  return status === 410 || (status === 400 && ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"].includes(reason));
}

function isDeadToken({ status, reason }) {
  return status === 410 || (status === 400 && ["BadDeviceToken", "Unregistered"].includes(reason));
}

module.exports = { APNs, RecordingAPNs, payloadFor, arrivalPayload, arrivalHeaders, stopArrivalPayload, stopArrivalHeaders, isGone, isDeadToken };
