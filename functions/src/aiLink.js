const crypto = require("node:crypto");
const { arrivals } = require("./state");
const { startBus, STARTER_LIFETIME } = require("./watchStart");
const { isGone } = require("./apns");
const { ALERT_TOKEN } = require("./alertFields");
const { findStops, planTrip } = require("./aiStops");
const { validCustomer } = require("./entitlement");
const { coordinate } = require("./geo");
const { clientIp } = require("./clientIp");
const { stationName, stationCodes, forecastLine, crowdSlots, trainStatus, routeFor, hoursFor, tripPush, sgDay, MAX_TRIP_NAME } = require("./aiTools");

const LINK = /^[A-Za-z0-9-]{32,64}$/;
const STARTER = /^[A-Za-z0-9-]{32,64}$/;
const REQUEST = /^[A-Za-z0-9_-]{20,64}$/;
const GRANT = /^[A-Za-z0-9_-]{1,128}$/;
const DEVICE = /^[A-Za-z0-9_-]{16,64}$/;
const RULE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const STOP = /^\d{5}$/;
const SERVICE = /^[0-9A-Za-z]{1,5}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_FORMAT = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;
const CODE_KEY = "code:";
const HOST = /^[a-z0-9.-]{1,80}$/;
const REMINDER_OPS = ["tool.set_leave_reminder", "tool.list_leave_reminders", "tool.delete_leave_reminder"];
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const ENVIRONMENTS = ["sandbox", "production"];

const LINK_LIFETIME = 90 * 24 * 3600 * 1000;
const PRO_GRACE = 7 * 24 * 3600 * 1000;
const OWNER_LINKS = 3;
const ORPHAN_AGE = 3_600_000;
const CAPS = ["trip"];
const TRAIN_CACHE = 60_000;
const STATION_QUERY = /^[A-Za-z0-9 .'-]{2,40}$/;
const USED_EVERY = 3_600_000;
const PAIR_WINDOW = 10 * 60 * 1000;
const MAX_TRIES = 5;
const SWEEP_PAIRING = 15 * 60 * 1000;
const SWEEP_CAP = 500;
const MAX_FOLDERS = 12;
const MAX_STOPS = 60;
const MAX_TEXT = 80;
const SIGNATURE_WINDOW = 60_000;
const MAX_BODY = 131_072;
const MAX_SERVICES = 40;
const MAX_CLIENT = 24;
const MAX_RULES = 5;
const MAX_RULE_WINDOW = 60;
const BOARD_CACHE = 20_000;
const BOARD_ENTRIES = 200;
const DEPARTED_AFTER = 30_000;
const ALERT_GAP = 300_000;
const ALERT_LIFETIME = 300;
const ALERT_TIMEOUT = 5000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SINGAPORE = 8 * HOUR;
const LIMITS = { reads: 60, nobus: 12, alert: 8, live: 6, rules: 20, approve: 10 };
const HOURLY = ["reads", "nobus", "approve"];
const PEEK_IP = 30;
const PEEK_REQUEST = 20;
const PEEK_KEY = "peek:";
const MAX_FIND = 10;
const MAX_QUERY = 60;
const LOADS = { SEA: "seats", SDA: "standing", LSD: "full" };
const TYPES = { SD: "single", DD: "double", BD: "bendy" };
const UNLINKED = { error: "unlinked" };

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");

function same(a, b) {
  const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function sign(secret, direction, t, body) {
  return crypto.createHmac("sha256", secret).update(`${direction}.${t}.`).update(body).digest("hex");
}

function signature(secret, body, at, direction = "w2f") {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${sign(secret, direction, t, body)}`;
}

function verified(header, secret, body, at) {
  if (typeof secret !== "string" || secret.length < 32) return false;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(String(header ?? ""));
  if (!match) return false;
  const fresh = Math.abs(at - Number(match[1]) * 1000) <= SIGNATURE_WINDOW;
  return same(match[2], sign(secret, "w2f", match[1], body)) && fresh;
}

function validSecret(value) {
  return typeof value === "string" && value.length >= 32 && value.length <= 256;
}

const NAME_CHARS = /^[\p{L}\p{M}\p{N} .,'\u2019&()#\u2013-]+$/u;
const WEB_NAME = /(www\.|\b[a-z0-9-]+\.(com|net|org|sg|io|app|co|me|ly|gov|edu|xyz|info|dev)\b)/i;

function safeName(value) {
  const clean = value.trim();
  const length = Array.from(clean).length;
  return length >= 1 && length <= MAX_TRIP_NAME && NAME_CHARS.test(clean) && !WEB_NAME.test(clean);
}

function text(value) {
  if (typeof value !== "string" || CONTROL.test(value)) return null;
  const trimmed = value.trim();
  const length = Array.from(trimmed).length;
  return length >= 1 && length <= MAX_TEXT ? trimmed : null;
}

function clientName(value) {
  const clean = typeof value === "string" ? value.replace(/[^A-Za-z0-9 .-]/g, "").replace(/ +/g, " ").trim().slice(0, MAX_CLIENT).trim() : "";
  return clean || "Your AI";
}

function hostName(value) {
  return typeof value === "string" && HOST.test(value) ? value : null;
}

function walkValue(value) {
  return Number.isInteger(value) && value >= 1 && value <= 30 ? value : null;
}

function favouritesFrom(input) {
  if (input == null) return { folders: [] };
  const folders = input.folders ?? [];
  if (typeof input !== "object" || !Array.isArray(folders) || folders.length > MAX_FOLDERS) return null;
  let total = 0;
  const result = [];
  for (const folder of folders) {
    const name = text(folder?.name);
    const stops = folder?.stops ?? [];
    if (!name || !Array.isArray(stops)) return null;
    const kept = [];
    for (const stop of stops) {
      total += 1;
      const stopName = text(stop?.name);
      const road = text(stop?.road);
      const services = stop?.services ?? [];
      const walk = stop?.walk ?? null;
      const valid = total <= MAX_STOPS && STOP.test(stop?.code ?? "") && stopName && road
        && Array.isArray(services) && services.length <= MAX_SERVICES && services.every((service) => typeof service === "string" && SERVICE.test(service))
        && (walk === null || walkValue(walk));
      if (!valid) return null;
      kept.push({ code: stop.code, name: stopName, road, services: [...new Set(services)], ...(walk === null ? {} : { walk }) });
    }
    result.push({ name, stops: kept });
  }
  return { folders: result };
}

function stops(record) {
  return (record.favourites?.folders ?? []).flatMap((folder) => (folder.stops ?? []).map((stop) => ({ ...stop, services: stop.services ?? [] })));
}

function shared(record, code, service) {
  const matches = stops(record).filter((stop) => stop.code === code);
  if (!matches.length) return null;
  const services = [...new Set(matches.flatMap((stop) => stop.services))];
  if (service && !services.includes(service)) return null;
  return { name: matches[0].name, road: matches[0].road, services, walk: matches.find((stop) => stop.walk)?.walk ?? null };
}

const stamp = (record) => Math.max(record.updatedAt ?? 0, record.usedAt ?? 0);

function alive(record, at) {
  return Boolean(record) && !record.revoking && typeof record.secretHash === "string" && at - stamp(record) <= LINK_LIFETIME;
}

function touched(record, at) {
  return at - (record.usedAt ?? 0) < USED_EVERY ? record : { ...record, usedAt: at, keepAt: Math.max(stamp(record), at) };
}

function markUsed(links, link, at) {
  return links().child(link).transaction((current) => (current === null ? null : current.revoking || at - (current.usedAt ?? 0) < USED_EVERY ? undefined : touched(current, at)));
}

function freeSlot(owners, owner, link) {
  if (!owners || typeof owner !== "string") return Promise.resolve();
  return owners().child(owner).transaction((current) => {
    if (current === null || !(link in current)) return current === null ? null : undefined;
    const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== link));
    return Object.keys(rest).length ? rest : null;
  }).catch(() => {});
}

function proEnded(record, at) {
  return typeof record?.proUntil === "number" && at > record.proUntil + PRO_GRACE;
}

function known(record, grant, at) {
  return alive(record, at) && typeof grant === "string" && Boolean(record.clients?.[grant]);
}

function charge(counters, kind, at) {
  const c = counters ?? {};
  const bucket = HOURLY.includes(kind) ? Math.floor(at / HOUR) : Math.floor((at + SINGAPORE) / DAY);
  const used = c[kind]?.b === bucket ? c[kind].n : 0;
  if (used >= LIMITS[kind] || (kind === "alert" && at - (c.alert?.at ?? 0) < ALERT_GAP)) return null;
  return { ...c, [kind]: { b: bucket, n: used + 1, at } };
}

function refund(counters, kind, at, before) {
  const c = counters ?? {};
  return c[kind]?.at === at ? { ...c, [kind]: before ?? null } : c;
}

function upcoming(service, at) {
  return arrivals(service).filter(({ time }) => time >= at - DEPARTED_AFTER);
}

function busList(service, at) {
  return upcoming(service, at).slice(0, 3).map(({ bus, time }) => ({
    minutes: Math.max(0, Math.floor((time - at) / 60_000)),
    eta: time,
    load: LOADS[bus.Load] ?? null,
    type: TYPES[bus.Type] ?? null,
  }));
}

function leavePush({ link, service, stopCode, stopName, minutes, next = [], walk = null, client = "", eta, now }) {
  const id = `ai-${sha(link).slice(0, 16)}`;
  const body = walk
    ? { "loc-key": "AILeaveBodyWalk", "loc-args": [String(walk), stopName] }
    : next.length
      ? { "loc-key": "AILeaveBodyNext", "loc-args": [String(next[0]), stopName] }
      : { "loc-key": "AILeaveBody", "loc-args": [stopName] };
  return {
    headers: { "apns-expiration": String(Math.floor(now / 1000) + ALERT_LIFETIME), "apns-collapse-id": id },
    payload: {
      aps: {
        alert: {
          "title-loc-key": "AILeaveTitle",
          "title-loc-args": [service, String(minutes)],
          ...body,
          ...(client ? { "subtitle-loc-key": "AILeaveVia", "subtitle-loc-args": [client] } : {}),
        },
        sound: "default",
        category: "BUS_ARRIVING",
        "thread-id": id,
        "interruption-level": "active",
        "content-available": 1,
      },
      arrival: { service, stopCode, eta: Math.round(eta / 1000), ai: true },
    },
  };
}

function dropIndex(ruleIndex, ids) {
  return ids.length && ruleIndex ? ruleIndex().update(Object.fromEntries(ids.map((id) => [id, null]))) : null;
}

function makeRevoke({ url, secret, fetcher = fetch, now = () => Date.now() }) {
  return async (body) => {
    const base = String(url() ?? "").replace(/\/+$/, "");
    const key = secret();
    if (!/^https?:\/\/[^\s/]+/.test(base) || !validSecret(key)) throw new Error("revoke not configured");
    const raw = JSON.stringify(body);
    const response = await fetcher(`${base}/internal/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ai-signature": signature(key, raw, now(), "f2w") },
      body: raw,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      throw new Error("revoke unreachable");
    });
    if (!response.ok) throw new Error(`revoke ${response.status}`);
  };
}

async function sweep({ links, pairings, ruleIndex, owners = null, revoke, now = () => Date.now(), log = console, cap = SWEEP_CAP }) {
  const at = now();
  const result = { pairings: 0, expired: 0, revoked: 0, pending: 0 };
  const stale = (await pairings().orderByChild("createdAt").endAt(at - SWEEP_PAIRING).limitToFirst(cap).get()).val() ?? {};
  for (const key of Object.keys(stale)) {
    await pairings().child(key).remove();
    result.pairings += 1;
  }
  const handled = new Set();
  const finish = async (link, still) => {
    handled.add(link);
    try {
      await revoke({ link });
    } catch (error) {
      log.warn?.(`aiLink sweep revoke failed: ${error.message}`);
      return false;
    }
    const removed = await links().child(link).transaction((current) => (current === null || still(current) ? null : undefined));
    return removed.committed;
  };
  const expired = (await links().orderByChild("keepAt").endAt(at - LINK_LIFETIME).limitToFirst(cap).get()).val() ?? {};
  for (const [link, record] of Object.entries(expired)) {
    if (record?.revoking) continue;
    const old = (current) => !(stamp(current) > at - LINK_LIFETIME) && !current.revoking;
    if (!old(record)) {
      await links().child(link).transaction((current) => (current === null ? null : current.keepAt === undefined && !current.revoking ? { ...current, keepAt: stamp(current) } : undefined));
      continue;
    }
    const ids = Object.keys(record?.rules ?? {});
    if (await finish(link, old)) {
      result.expired += 1;
      await freeSlot(owners, record.owner, link);
      await dropIndex(ruleIndex, ids);
      continue;
    }
    const tombstone = await links().child(link).transaction((current) => (current === null ? null : old(current) ? { revoking: true, updatedAt: at } : undefined));
    if (tombstone.committed) await dropIndex(ruleIndex, ids);
  }
  const pending = (await links().orderByChild("revoking").equalTo(true).limitToFirst(cap).get()).val() ?? {};
  for (const link of Object.keys(pending)) {
    if (handled.has(link)) continue;
    result.pending += 1;
    if (await finish(link, (current) => current.revoking === true)) result.revoked += 1;
  }
  return result;
}

function describeDays(days) {
  if (days.length === 7) return "every day";
  if (days.join() === "mon,tue,wed,thu,fri") return "weekdays";
  if (days.join() === "sat,sun") return "weekends";
  return days.map((day) => day[0].toUpperCase() + day.slice(1)).join(", ");
}

const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function makeAILinkHandler({ links, pairings, starters, proOwner, stops: loadStops = async () => null, fetchStop, makeAPNs, revoke, secret, ruleIndex, proStatus, owners = null, lta = { guard: (read) => read() }, hours = () => ({}), fetchTrainAlerts = async () => { throw new Error("no train feed"); }, crowdForecasts = null, reminders = () => false, emulated = false, now = () => Date.now(), log = console, ids = () => crypto.randomBytes(8).toString("hex") }) {
  const unindex = (list) => dropIndex(ruleIndex, list);
  const boards = new Map();
  let trainCache = null;

  function board(stopCode) {
    const cached = boards.get(stopCode);
    if (cached && now() - cached.at < BOARD_CACHE) return cached.promise;
    const at = now();
    for (const [key, entry] of boards) {
      if (boards.size > BOARD_ENTRIES && at - entry.at >= BOARD_CACHE) boards.delete(key);
    }
    const entry = { at };
    entry.promise = Promise.resolve().then(() => lta.guard(() => fetchStop(stopCode))).then(
      (services) => ({ at, services }),
      (error) => {
        if (boards.get(stopCode) === entry) boards.delete(stopCode);
        if (!error?.busy) log.warn?.(`aiLink ${/LTA \d+/.exec(String(error?.message))?.[0] ?? "LTA unavailable"}`);
        return { failed: error?.busy ? "busy" : "unavailable" };
      },
    );
    boards.set(stopCode, entry);
    return entry.promise;
  }

  async function mutate(link, apply) {
    let out = UNLINKED;
    await links().child(link).transaction((current) => {
      out = UNLINKED;
      if (current === null) return null;
      const done = apply(current);
      out = done.out;
      return done.record;
    });
    return out;
  }

  function use(link, grant, at, apply) {
    return mutate(link, (current) => {
      if (!known(current, grant, at)) return { out: UNLINKED };
      if (proEnded(current, at)) return { out: { error: "pro_ended" } };
      const done = apply(current);
      if (!done.record) return done;
      const clients = { ...done.record.clients, [grant]: { ...done.record.clients[grant], lastUsedAt: at } };
      return { out: done.out, record: touched({ ...done.record, clients }, at) };
    });
  }

  function giveBack(link, grant, kind, at, before) {
    return use(link, grant, at, (current) => ({ out: null, record: { ...current, counters: refund(current.counters, kind, at, before) } }));
  }

  async function discard(link) {
    const record = (await links().child(link).get()).val();
    const dropped = Object.keys(record?.rules ?? {});
    await release(record?.owner, link);
    try {
      await revoke({ link });
    } catch (error) {
      log.warn?.(`aiLink revoke failed: ${error.message}`);
      await links().child(link).set({ revoking: true, updatedAt: now() });
      await unindex(dropped);
      return false;
    }
    await links().child(link).remove();
    await unindex(dropped);
    if (record?.pairing?.codeHash) await pairings().child(`${CODE_KEY}${record.pairing.codeHash}`).remove();
    return true;
  }

  const release = (owner, link) => freeSlot(owners, owner, link);

  async function claimSlot(owner, link, at, { force, device }) {
    if (!owners || typeof owner !== "string") return true;
    const slot = owners().child(owner);
    const listed = (await slot.get()).val() ?? {};
    const dead = [];
    const orphans = [];
    for (const other of Object.keys(listed)) {
      if (other === link) continue;
      const record = (await links().child(other).get()).val();
      if (!alive(record, at) || record.owner !== owner) dead.push(other);
      else if ((typeof device === "string" && record.device === device) || (Object.keys(record.clients ?? {}).length === 0 && at - (Number(listed[other]) || 0) > ORPHAN_AGE)) orphans.push(other);
    }
    if (!force && !(link in listed) && Object.keys(listed).length - dead.length >= OWNER_LINKS) {
      for (const other of orphans) await discard(other);
      dead.push(...orphans);
    }
    let granted = false;
    await slot.transaction((current) => {
      granted = false;
      const entries = { ...(current ?? {}) };
      for (const key of dead) delete entries[key];
      if (!(link in entries) && Object.keys(entries).length >= OWNER_LINKS && !force) return current === null ? null : undefined;
      granted = true;
      entries[link] = at;
      return entries;
    });
    return granted;
  }

  async function authed(body, at) {
    if (!LINK.test(body.link ?? "") || !validSecret(body.secret)) return { bad: true };
    const record = (await links().child(body.link).get()).val();
    const match = same(sha(body.secret), record?.secretHash ?? "");
    return alive(record, at) && match ? { record } : { missing: true };
  }

  async function put(body, response, at, ip) {
    const { link, secret: given, alertToken, environment, transaction, customer, starter, allow, device, takeover } = body;
    const caps = body.caps === undefined ? [] : Array.isArray(body.caps) && body.caps.length <= 8 && body.caps.every((cap) => typeof cap === "string" && CAPS.includes(cap)) ? [...new Set(body.caps)] : null;
    const favourites = body.favourites === undefined && body.shared != null ? favouritesFrom(body.shared) ?? { folders: [] } : favouritesFrom(body.favourites);
    const valid = LINK.test(link ?? "") && validSecret(given) && ALERT_TOKEN.test(alertToken ?? "") && ENVIRONMENTS.includes(environment)
      && DEVICE.test(device ?? "") && (takeover == null || typeof takeover === "boolean") && (starter == null || STARTER.test(starter)) && typeof allow?.alerts === "boolean" && typeof allow?.live === "boolean" && favourites && caps;
    if (!valid) return response.status(400).send("bad link");

    let existing = (await links().child(link).get()).val();
    if (existing?.revoking) {
      try {
        await revoke({ link });
      } catch {
        return response.status(503).send("try again");
      }
      await links().child(link).remove();
      existing = null;
    }
    const current = alive(existing, at) ? existing : null;
    if (current && !same(sha(given), current.secretHash)) return response.status(404).send("not found");
    if (current?.device && !same(device, current.device) && takeover !== true) return response.status(409).json({ error: "other_device" });

    const check = emulated ? { owner: null, expires: null } : proStatus ? await proStatus(transaction, validCustomer(customer) ? customer : null, { ip, scope: link }) : { owner: await proOwner(transaction), expires: null };
    if (check.limited) return response.status(429).send("slow down");
    if (check.unavailable) return response.status(503).send("try again");
    const owner = check.owner;
    if (!emulated && !owner) {
      if (current) await discard(link);
      return response.status(403).send("not pro");
    }

    if (!(await claimSlot(owner ?? null, link, at, { force: Boolean(current) || emulated, device }))) return response.status(422).json({ error: "too_many_links" });

    let outcome = "denied";
    await links().child(link).transaction((record) => {
      outcome = "denied";
      const base = alive(record, at) ? record : null;
      if (record?.revoking) {
        outcome = "busy";
        return undefined;
      }
      if (base && !same(sha(given), base.secretHash)) return undefined;
      if (base?.device && !same(device, base.device) && takeover !== true) {
        outcome = "other";
        return undefined;
      }
      outcome = base ? "replaced" : "created";
      const next = {
        secretHash: base ? base.secretHash : sha(given),
        device,
        alertToken,
        environment,
        owner,
        proUntil: check.expires ?? null,
        starter: starter ?? null,
        allow: { alerts: allow.alerts, live: allow.live },
        caps: caps.length ? caps : null,
        favourites: favourites.folders.length ? favourites : null,
        clients: base?.clients ?? null,
        counters: base?.counters ?? null,
        pairing: base?.pairing ?? null,
        usedAt: base?.usedAt ?? null,
        keepAt: at,
        updatedAt: at,
      };
      return { ...next, rules: base?.rules ?? null };
    });
    if (!current && outcome !== "created" && outcome !== "replaced") await release(owner, link);
    if (outcome === "denied") return response.status(404).send("not found");
    if (outcome === "busy") return response.status(503).send("try again");
    if (outcome === "other") return response.status(409).json({ error: "other_device" });
    if (check.legacy && starter) await starters().child(starter).transaction((entry) => (entry === null ? null : entry.owner === check.legacy ? { ...entry, owner } : undefined));
    log.info?.(`aiLink put ${outcome} ${environment} proof=${emulated ? "emulated" : check.proof ?? "apple"} stops=${favourites.folders.reduce((total, folder) => total + folder.stops.length, 0)}`);
    return response.status(204).end();
  }

  async function closeWindow(link, at) {
    let hash = null;
    const closed = await mutate(link, (current) => {
      hash = current.pairing?.codeHash ?? null;
      return alive(current, at) && current.pairing?.expires > at ? { out: true, record: { ...current, pairing: null } } : { out: null };
    });
    if (closed && hash) await pairings().child(`${CODE_KEY}${hash}`).transaction((entry) => (entry === null ? null : { ...entry, used: true }));
    return Boolean(closed);
  }

  async function pair(link, at) {
    let code = "";
    let hash = "";
    let claimed = false;
    for (let attempt = 0; attempt < 5 && !claimed; attempt += 1) {
      code = Array.from({ length: 8 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join("");
      hash = sha(code);
      const result = await pairings().child(`${CODE_KEY}${hash}`).transaction((entry) => (entry && entry.expires > at ? undefined : { link, expires: at + PAIR_WINDOW, createdAt: at }));
      claimed = result.committed;
    }
    if (!claimed) return null;
    let previous = null;
    const out = await mutate(link, (current) => {
      previous = current.pairing?.codeHash ?? null;
      return alive(current, at) ? { out: true, record: { ...current, pairing: { codeHash: hash, expires: at + PAIR_WINDOW } } } : { out: null };
    });
    if (!out) {
      await pairings().child(`${CODE_KEY}${hash}`).remove();
      return null;
    }
    if (previous && previous !== hash) await pairings().child(`${CODE_KEY}${previous}`).remove();
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expires: at + PAIR_WINDOW };
  }

  function choicesFor(id, match) {
    const digest = crypto.createHmac("sha256", String(secret() ?? "")).update(`choices.${id}`).digest();
    const taken = new Set([match]);
    const decoys = [];
    for (let i = 0; decoys.length < 2; i += 1) {
      let value = 10 + ((digest[i * 2] << 8) | digest[i * 2 + 1]) % 90;
      while (taken.has(value)) value = 10 + ((value - 10 + 1) % 90);
      taken.add(value);
      decoys.push(value);
    }
    const slot = digest[8] % 3;
    const list = [...decoys];
    list.splice(slot, 0, match);
    return list;
  }

  async function peek(request, body, response, at) {
    const address = clientIp(request);
    const key = `${PEEK_KEY}${sha(`${secret() ?? ""}|${address}`).slice(0, 32)}`;
    const bucket = Math.floor(at / 60_000);
    let allowed = false;
    await pairings().child(key).transaction((current) => {
      allowed = false;
      const used = current?.b === bucket ? current.n : 0;
      if (used >= PEEK_IP) return current === null ? null : { ...current, createdAt: at };
      allowed = true;
      return { b: bucket, n: used + 1, createdAt: at };
    });
    if (!allowed) return response.status(429).send("slow down");
    const id = body.request;
    if (!REQUEST.test(id ?? "")) return response.status(404).send("not found");
    let shown = null;
    let limited = false;
    await pairings().child(id).transaction((entry) => {
      shown = null;
      limited = false;
      if (entry === null) return null;
      if (entry.state !== "pending" || at - entry.createdAt >= PAIR_WINDOW) return undefined;
      const window = Math.floor(at / PAIR_WINDOW);
      const used = entry.peeks?.w === window ? entry.peeks.n : 0;
      if (used >= PEEK_REQUEST) {
        limited = true;
        return undefined;
      }
      shown = entry;
      return { ...entry, peeks: { w: window, n: used + 1 } };
    });
    if (limited) return response.status(429).send("slow down");
    if (!shown) return response.status(404).send("not found");
    return response.json({ client: shown.client, host: shown.host ?? null, age: Math.floor((at - shown.createdAt) / 1000), ...(Number.isInteger(shown.match) ? { choices: choicesFor(id, shown.match) } : {}) });
  }

  async function app(request, response) {
    const at = now();
    if (request.method === "PUT") return put(request.body ?? {}, response, at, clientIp(request));
    if (request.method !== "POST" && request.method !== "DELETE") return response.status(405).end();
    const body = request.body ?? {};
    if (request.method === "POST" && body.action === "peek") return peek(request, body, response, at);
    const found = await authed(body, at);
    if (found.bad) return response.status(400).send("bad request");
    if (found.missing) return response.status(404).send("not found");
    const { link } = body;

    if (request.method === "DELETE") {
      const done = await discard(link);
      log.info?.(`aiLink deleted ${done ? "revoked" : "revoking"}`);
      return response.status(204).end();
    }

    const { action, request: pending, grant } = body;
    if (action === "pair") {
      const opened = await pair(link, at);
      return opened ? response.json(opened) : response.status(503).send("try again");
    }
    if (action === "approve" || action === "deny") {
      if (!REQUEST.test(pending ?? "")) return response.status(400).send("bad request");
      if (action === "deny") {
        await pairings().child(pending).transaction((entry) => (entry === null ? null : entry.state === "pending" ? { ...entry, state: "denied" } : undefined));
        return response.status(204).end();
      }
      const waiting = (await pairings().child(pending).get()).val();
      if (waiting?.state !== "pending" || at - waiting.createdAt >= PAIR_WINDOW) return response.status(404).send("not found");
      const windowOpen = found.record.pairing?.expires > at;
      if (!windowOpen && !(DEVICE.test(body.device ?? "") && found.record.device && same(body.device, found.record.device))) return response.status(409).json({ error: "other_device" });
      let allowed = false;
      await mutate(link, (current) => {
        const counters = alive(current, at) ? charge(current.counters, "approve", at) : null;
        allowed = Boolean(counters);
        return counters ? { out: true, record: { ...current, counters } } : { out: null };
      });
      if (!allowed) return response.status(429).send("slow down");
      if (Number.isInteger(waiting.match) && body.match !== waiting.match) {
        await pairings().child(pending).transaction((entry) => (entry === null ? null : entry.state === "pending" ? { ...entry, state: "denied" } : undefined));
        return response.status(403).json({ error: "wrong_match" });
      }
      if (windowOpen) await closeWindow(link, at);
      let outcome = 404;
      await pairings().child(pending).transaction((entry) => {
        outcome = 404;
        if (entry === null) return null;
        if (entry.state !== "pending" || at - entry.createdAt >= PAIR_WINDOW) return undefined;
        outcome = 204;
        return { ...entry, state: "approved", link };
      });
      return outcome === 204 ? response.status(204).end() : response.status(404).send("not found");
    }
    if (action === "request") {
      if (!REQUEST.test(pending ?? "")) return response.status(400).send("bad request");
      const entry = (await pairings().child(pending).get()).val();
      if (entry?.state !== "pending" || at - entry.createdAt >= PAIR_WINDOW) return response.status(404).send("not found");
      return response.json({ client: entry.client, host: entry.host ?? null, age: Math.floor((at - entry.createdAt) / 1000), ...(Number.isInteger(entry.match) ? { choices: choicesFor(pending, entry.match) } : {}) });
    }
    if (action === "status") {
      const { pairing } = found.record;
      const clients = found.record.clients ?? {};
      const rules = found.record.rules ?? {};
      return response.json({
        clients: Object.entries(clients).map(([id, client]) => ({ grant: id, name: client.name, createdAt: client.createdAt, lastUsedAt: client.lastUsedAt ?? null })),
        rules: Object.entries(rules).sort(([, a], [, b]) => a.createdAt - b.createdAt).map(([id, rule]) => ({ id, stopCode: rule.stopCode, service: rule.service, days: rule.days, from: rule.from, to: rule.to, walk: rule.walk ?? null })),
        pairing: (pairing?.expires ?? 0) > at,
        ...(DEVICE.test(body.device ?? "") ? { owner: Boolean(found.record.device) && same(body.device, found.record.device) } : {}),
      });
    }
    if (action === "removeReminder") {
      if (!RULE_ID.test(body.id ?? "")) return response.status(400).send("bad request");
      let removed = false;
      await mutate(link, (current) => {
        removed = false;
        if (!alive(current, at)) return { out: null };
        const rules = current.rules ?? {};
        if (!(body.id in rules)) return { out: false };
        const rest = Object.fromEntries(Object.entries(rules).filter(([id]) => id !== body.id));
        removed = true;
        return { out: true, record: { ...current, rules: Object.keys(rest).length ? rest : null } };
      });
      if (removed) await unindex([body.id]);
      return response.status(204).end();
    }
    if (action === "remove") {
      if (!GRANT.test(grant ?? "")) return response.status(400).send("bad request");
      await dropClient(link, grant, at);
      try {
        await revoke({ link, grant });
      } catch (error) {
        log.warn?.(`aiLink revoke failed: ${error.message}`);
      }
      return response.status(204).end();
    }
    return response.status(400).send("bad action");
  }

  async function createPairing(body, at) {
    if (!REQUEST.test(body.request ?? "")) return { error: "bad_request" };
    const client = clientName(body.client);
    const host = hostName(body.host);
    const matched = body.match !== undefined && body.match !== null;
    if (matched && !(Number.isInteger(body.match) && body.match >= 10 && body.match <= 99)) return { error: "bad_request" };
    await pairings().child(body.request).transaction((entry) => (entry && at - entry.createdAt < PAIR_WINDOW ? undefined : { client, host, createdAt: at, state: "pending", tries: 0, ...(matched ? { match: body.match } : {}) }));
    return { ok: true };
  }

  async function pairingStatus(body, at) {
    if (!REQUEST.test(body.request ?? "")) return { error: "bad_request" };
    let out = { state: "expired" };
    await pairings().child(body.request).transaction((entry) => {
      out = { state: "expired" };
      if (entry === null) return null;
      if (at - entry.createdAt >= PAIR_WINDOW || !["pending", "approved", "denied"].includes(entry.state)) return null;
      if (entry.state === "pending") {
        out = { state: "pending" };
        return undefined;
      }
      out = entry.state === "approved" ? { state: "approved", link: entry.link } : { state: "denied" };
      return null;
    });
    return out;
  }

  async function redeem(body, at) {
    if (!REQUEST.test(body.request ?? "")) return { error: "bad_request" };
    const entry = (await pairings().child(body.request).get()).val();
    if (!entry || entry.state !== "pending" || at - entry.createdAt >= PAIR_WINDOW) return { error: "expired" };
    const code = String(body.code ?? "").toUpperCase().replace(/[\s-]/g, "");
    if (!CODE_FORMAT.test(code)) return { error: "bad_code" };
    let tried = false;
    await pairings().child(body.request).transaction((current) => {
      tried = false;
      if (current === null) return null;
      if (current.state !== "pending" || (current.tries ?? 0) >= MAX_TRIES) return undefined;
      tried = true;
      return { ...current, tries: (current.tries ?? 0) + 1 };
    });
    if (!tried) return { error: "locked" };
    const hash = sha(code);
    let found = null;
    await pairings().child(`${CODE_KEY}${hash}`).transaction((current) => {
      found = current;
      return current === null ? null : current.used ? undefined : { ...current, used: true };
    });
    if (!found) return { error: "bad_code" };
    if (found.used || found.expires <= at) return { error: "expired" };
    const closed = await mutate(found.link, (current) => (alive(current, at) && current.pairing?.codeHash === hash && current.pairing.expires > at
      ? { out: true, record: { ...current, pairing: null } }
      : { out: null }));
    if (!closed) return { error: "expired" };
    await pairings().child(body.request).transaction((current) => (current === null ? null : { ...current, state: "consumed", link: found.link }));
    return { link: found.link };
  }

  async function grantCreated(body, at) {
    if (!LINK.test(body.link ?? "") || !GRANT.test(body.grant ?? "")) return { error: "bad_request" };
    let hash = null;
    const out = await mutate(body.link, (current) => {
      if (!alive(current, at)) return { out: null };
      hash = current.pairing?.codeHash ?? null;
      return { out: { ok: true }, record: { ...current, pairing: null, clients: { ...current.clients, [body.grant]: { name: clientName(body.client), createdAt: at, lastUsedAt: null } } } };
    });
    if (hash) await pairings().child(`${CODE_KEY}${hash}`).remove();
    return out ?? UNLINKED;
  }

  async function dropClient(link, grant, at) {
    let dropped = [];
    await mutate(link, (current) => {
      dropped = [];
      if (!alive(current, at)) return { out: null };
      const rest = Object.fromEntries(Object.entries(current.clients ?? {}).filter(([id]) => id !== grant));
      const rules = Object.fromEntries(Object.entries(current.rules ?? {}).filter(([, rule]) => rule.grant !== grant));
      dropped = Object.keys(current.rules ?? {}).filter((id) => !(id in rules));
      return { out: true, record: { ...current, clients: Object.keys(rest).length ? rest : null, rules: Object.keys(rules).length ? rules : null } };
    });
    await unindex(dropped);
  }

  async function grantRemoved(body, at) {
    if (!LINK.test(body.link ?? "") || !GRANT.test(body.grant ?? "")) return { error: "bad_request" };
    await dropClient(body.link, body.grant, at);
    return { ok: true };
  }

  const stopArgs = (body) => (STOP.test(body.stop_code ?? "") ? null : { error: "invalid", field: "stop_code" });
  const serviceArgs = (body) => (SERVICE.test(body.service ?? "") ? null : { error: "invalid", field: "service" });

  function readCharge(link, grant, at, build) {
    return use(link, grant, at, (current) => {
      const counters = charge(current.counters, "reads", at);
      if (!counters) return { out: { error: "rate_limited" } };
      return { out: build(current), record: { ...current, counters } };
    });
  }

  async function locate(body, at, withService) {
    const map = await loadStops();
    let stop = map?.get(body.stop_code) ?? null;
    const viaBoard = !map || map.servicesKnown === false;
    let fail = map && !stop ? "unknown_stop" : !viaBoard && withService && !stop.services.includes(body.service) ? "unknown_service" : null;
    if (fail || viaBoard) {
      const record = (await links().child(body.link).get()).val();
      if (!known(record, body.grant, at)) return { unlinked: true };
    }
    if (!fail && viaBoard) {
      const fetched = await board(body.stop_code);
      const names = fetched.failed ? [] : fetched.services.map((service) => service.ServiceNo);
      fail = fetched.failed ? fetched.failed : !stop && !names.length ? "unknown_stop" : withService && !names.includes(body.service) ? "unknown_service" : null;
      stop = { code: body.stop_code, name: stop?.name ?? body.stop_code, road: stop?.road ?? "", services: names };
    }
    return fail ? { fail } : { stop };
  }

  const listFavourites = (body, at) => readCharge(body.link, body.grant, at, (record) => {
    const folders = (record.favourites?.folders ?? []).map((folder) => ({
      name: folder.name,
      stops: (folder.stops ?? []).map((stop) => ({ stop_code: stop.code, stop_name: stop.name, road: stop.road, services: stop.services ?? [], walk_minutes: stop.walk ?? null })),
    }));
    return { shared: folders.some((folder) => folder.stops.length > 0), folders };
  });

  function tripEnd(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (value.stop_code !== undefined) return Object.keys(value).length === 1 && typeof value.stop_code === "string" && STOP.test(value.stop_code) ? { stop_code: value.stop_code } : null;
    return Object.keys(value).length === 2 && typeof value.lat === "number" && typeof value.lon === "number" && coordinate(value.lat, value.lon) ? { lat: value.lat, lon: value.lon } : null;
  }

  async function planTripTool(body, at) {
    const from = tripEnd(body.from);
    const to = tripEnd(body.to);
    const limit = body.limit ?? 5;
    if (!from) return { error: "invalid", field: "from" };
    if (!to) return { error: "invalid", field: "to" };
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND) return { error: "invalid", field: "limit" };
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const map = await loadStops();
    if (!map || map.servicesKnown === false) return { error: "unavailable" };
    return planTrip(map, { from, to, limit });
  }

  async function findStopsTool(body, at) {
    const query = body.query ?? null;
    const near = body.near ?? null;
    const limit = body.limit ?? 5;
    if (query !== null && !(typeof query === "string" && query.length <= MAX_QUERY && !CONTROL.test(query) && /[A-Za-z0-9]/.test(query))) return { error: "invalid", field: "query" };
    if (near !== null && !(typeof near === "object" && typeof near.lat === "number" && typeof near.lon === "number" && coordinate(near.lat, near.lon))) return { error: "invalid", field: "near" };
    if (query === null && near === null) return { error: "invalid", field: "query" };
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND) return { error: "invalid", field: "limit" };
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const map = await loadStops();
    if (!map || map.servicesKnown === false) return { error: "unavailable" };
    return { stops: findStops(map, { query, near, limit }) };
  }

  async function getArrivals(body, at) {
    const invalid = stopArgs(body);
    const wanted = body.services ?? null;
    if (invalid) return invalid;
    if (wanted !== null && !(Array.isArray(wanted) && wanted.length <= MAX_SERVICES && wanted.every((service) => typeof service === "string" && SERVICE.test(service)))) return { error: "invalid", field: "services" };
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const located = await locate(body, at, false);
    if (located.unlinked) return UNLINKED;
    if (located.fail) return { error: located.fail };
    const fetched = await board(body.stop_code);
    if (fetched.failed) return { error: fetched.failed };
    const names = wanted ? [...new Set(wanted)] : located.stop.services;
    if (names.some((name) => !located.stop.services.includes(name) && !fetched.services.some((service) => service.ServiceNo === name))) return { error: "unknown_service" };
    return {
      stop_code: body.stop_code,
      stop_name: located.stop.name,
      road: located.stop.road,
      fetched_at: fetched.at,
      services: names.map((name) => ({ service: name, buses: busList(fetched.services.find((service) => service.ServiceNo === name), at) })),
    };
  }

  async function chargeFirst(body, at) {
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    return out.ok ? null : out;
  }

  function alertCheck(record) {
    if (!record.allow?.alerts || !record.alertToken) return { out: { sent: false, reason: "alerts_off" } };
    return { ok: true };
  }

  async function sendLeaveAlert(body, at) {
    const invalid = stopArgs(body) ?? serviceArgs(body);
    if (invalid) return invalid;
    const given = body.walk_minutes ?? null;
    if (given !== null && !walkValue(given)) return { error: "invalid", field: "walk_minutes" };
    const first = await chargeFirst(body, at);
    if (first) return first.error === "rate_limited" ? { sent: false, reason: "rate_limited" } : first;
    const located = await locate(body, at, true);
    if (located.unlinked) return UNLINKED;
    if (located.fail) return { sent: false, reason: located.fail };
    const gate = await use(body.link, body.grant, at, (current) => {
      const checked = alertCheck(current);
      if (checked.out) return checked;
      if (!charge(current.counters, "alert", at)) return { out: { sent: false, reason: "rate_limited" } };
      return { out: { open: true } };
    });
    if (!gate.open) return gate;
    const fetched = await board(body.stop_code);
    if (fetched.failed) return { sent: false, reason: "unavailable" };
    const buses = upcoming(fetched.services.find((service) => service.ServiceNo === body.service), at);
    if (!buses.length) return { sent: false, reason: "no_bus" };

    let claim = null;
    const out = await use(body.link, body.grant, at, (current) => {
      const again = alertCheck(current);
      if (again.out) return again;
      const counters = charge(current.counters, "alert", at);
      if (!counters) return { out: { sent: false, reason: "rate_limited" } };
      claim = { before: current.counters?.alert ?? null, token: current.alertToken, environment: current.environment, client: current.clients[body.grant].name ?? "", name: located.stop.name };
      return { out: { claimed: true }, record: { ...current, counters } };
    });
    if (!out.claimed) return out;

    const minutes = (time) => Math.max(0, Math.floor((time - at) / 60_000));
    const next = buses.slice(1, 3).map(({ time }) => minutes(time));
    const push = leavePush({ link: body.link, service: body.service, stopCode: body.stop_code, stopName: claim.name, minutes: minutes(buses[0].time), next, walk: given, client: claim.client, eta: buses[0].time, now: at });
    const apns = makeAPNs();
    let sent;
    try {
      sent = await apns.send({ token: claim.token, environment: claim.environment, pushType: "alert", priority: 10, headers: push.headers, payload: push.payload, timeout: ALERT_TIMEOUT });
    } catch {
      sent = { status: 0, reason: "error" };
    } finally {
      apns.close();
    }
    log.info?.(`aiLink alert APNs ${sent.status} ${sent.reason ?? ""}`.trim());
    if (sent.status === 200) return { sent: true, minutes: minutes(buses[0].time), next_minutes: next };
    await giveBack(body.link, body.grant, "alert", at, claim.before);
    if (isGone(sent)) {
      await mutate(body.link, (current) => (current.alertToken === claim.token ? { out: true, record: { ...current, alertToken: null } } : { out: null }));
      return { sent: false, reason: "alerts_off" };
    }
    return { sent: false, reason: "unavailable" };
  }

  async function startLive(body, at) {
    const invalid = stopArgs(body) ?? serviceArgs(body);
    if (invalid) return invalid;
    const first = await chargeFirst(body, at);
    if (first) return first.error === "rate_limited" ? { state: "rate_limited" } : first;
    const located = await locate(body, at, true);
    if (located.unlinked) return UNLINKED;
    if (located.fail) return { error: located.fail };
    const check = (current) => {
      if (!current.allow?.live || !current.starter) return { out: { state: "off" } };
      return { info: located.stop };
    };
    let claim = null;
    const out = await use(body.link, body.grant, at, (current) => {
      const again = check(current);
      if (again.out) return again;
      const live = charge(current.counters, "live", at);
      const counters = live;
      if (!counters || !charge(current.counters, "nobus", at)) return { out: { state: "rate_limited" } };
      claim = { before: current.counters?.live ?? null, starter: current.starter, owner: current.owner ?? null, info: again.info };
      return { out: { claimed: true }, record: { ...current, counters } };
    });
    if (!out.claimed) return out;

    const registered = (await starters().child(claim.starter).get()).val();
    let state = "off";
    if (registered && at - (registered.updatedAt ?? 0) <= STARTER_LIFETIME && (registered.owner ?? null) === claim.owner) {
      const outcome = await startBus({
        starters,
        starter: claim.starter,
        record: registered,
        params: { stopCode: body.stop_code, service: body.service, stopName: claim.info.name, road: claim.info.road },
        fetchStop: async (code) => {
          const fetched = await board(code);
          if (fetched.failed) throw new Error("LTA unavailable");
          return fetched.services;
        },
        makeAPNs,
        at,
      });
      state = { started: "started", nobus: "no_bus", too_soon: "rate_limited", unavailable: "unavailable", failed: "unavailable", gone: "off" }[outcome];
      log.info?.(`aiLink live ${outcome}`);
    }
    if (state !== "started") {
      await use(body.link, body.grant, at, (current) => {
        const counters = refund(current.counters, "live", at, claim.before);
        return { out: null, record: { ...current, counters: state === "no_bus" ? charge(counters, "nobus", at) ?? counters : counters } };
      });
    }
    return { state };
  }

  async function setReminder(body, at) {
    const invalid = stopArgs(body) ?? serviceArgs(body);
    if (invalid) return invalid;
    const { days, from, to } = body;
    const walk = body.walk_minutes ?? null;
    const chosen = Array.isArray(days) ? DAYS.filter((day) => days.includes(day)) : [];
    if (!Array.isArray(days) || chosen.length === 0 || !days.every((day) => DAYS.includes(day))) return { error: "invalid", field: "days" };
    if (!TIME.test(from ?? "") || !TIME.test(to ?? "")) return { error: "invalid", field: "time" };
    const length = minutesOf(to) - minutesOf(from);
    if (length <= 0 || length > MAX_RULE_WINDOW) return { error: "invalid", field: "time" };
    if (walk !== null && !walkValue(walk)) return { error: "invalid", field: "walk_minutes" };
    const first = await chargeFirst(body, at);
    if (first) return first;
    const located = await locate(body, at, true);
    if (located.unlinked) return UNLINKED;
    if (located.fail) return { error: located.fail };
    let made = null;
    const out = await use(body.link, body.grant, at, (current) => {
      const info = located.stop;
      if (!current.allow?.alerts || !current.alertToken) return { out: { error: "alerts_off" } };
      const minutesWalk = walk ?? shared(current, body.stop_code, body.service)?.walk;
      if (!minutesWalk) return { out: { error: "walk_needed" } };
      const rules = current.rules ?? {};
      if (Object.keys(rules).length >= MAX_RULES) return { out: { error: "too_many" } };
      const counters = charge(current.counters, "rules", at);
      if (!counters) return { out: { error: "rate_limited" } };
      const id = ids();
      const rule = { stopCode: body.stop_code, service: body.service, name: info.name, days: chosen, from, to, walk: minutesWalk, grant: body.grant, createdAt: at };
      const summary = `Bus ${body.service} at ${info.name}, ${describeDays(chosen)} ${from}-${to}, ${minutesWalk} min walk`;
      made = { id, rule };
      return { out: { id, summary }, record: { ...current, counters, rules: { ...rules, [id]: rule } } };
    });
    if (!out.id) return out;
    try {
      await ruleIndex().child(made.id).set({ link: body.link, grant: body.grant, stop: made.rule.stopCode, service: made.rule.service, days: made.rule.days, from, to, walk: made.rule.walk, createdAt: at, lastFired: null, pend: from });
    } catch {
      await mutate(body.link, (current) => ({ out: true, record: { ...current, rules: Object.fromEntries(Object.entries(current.rules ?? {}).filter(([key]) => key !== made.id)) } }));
      return { error: "unavailable" };
    }
    return out;
  }

  const listReminders = (body, at) => readCharge(body.link, body.grant, at, (record) => ({
    reminders: Object.entries(record.rules ?? {}).sort(([, a], [, b]) => a.createdAt - b.createdAt).map(([id, rule]) => ({ id, stop_code: rule.stopCode, stop_name: rule.name ?? null, service: rule.service, days: rule.days, from: rule.from, to: rule.to, walk_minutes: rule.walk ?? null })),
  }));

  async function deleteReminder(body, at) {
    if (!RULE_ID.test(body.id ?? "")) return { error: "invalid", field: "id" };
    const out = await use(body.link, body.grant, at, (current) => {
      const counters = charge(current.counters, "rules", at);
      if (!counters) return { out: { error: "rate_limited" } };
      const rules = current.rules ?? {};
      const rest = Object.fromEntries(Object.entries(rules).filter(([id]) => id !== body.id));
      return { out: { deleted: body.id in rules }, record: { ...current, counters, rules: Object.keys(rest).length ? rest : null } };
    });
    if (out.deleted) await unindex([body.id]);
    return out;
  }

  function tripName(value) {
    if (value === undefined || value === null) return null;
    return typeof value === "string" && safeName(value) ? value.trim() : false;
  }

  async function openTrip(body, at) {
    const to = tripEnd(body.to);
    const from = body.from === undefined || body.from === null ? null : tripEnd(body.from);
    const toName = tripName(body.to_name);
    const fromName = tripName(body.from_name);
    if (!to) return { error: "invalid", field: "to" };
    if (body.from !== undefined && body.from !== null && !from) return { error: "invalid", field: "from" };
    if (toName === false) return { error: "invalid", field: "to_name" };
    if (fromName === false) return { error: "invalid", field: "from_name" };
    const ends = [to, from].filter(Boolean);
    const first = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!first.ok) return first;
    let toTitle = toName;
    let fromTitle = fromName;
    if (ends.some((end) => end.stop_code !== undefined)) {
      const map = await loadStops();
      if (map && ends.some((end) => end.stop_code !== undefined && !map.get(end.stop_code))) return { error: "unknown_stop" };
      toTitle = to.stop_code !== undefined ? map?.get(to.stop_code)?.name ?? null : toName;
      fromTitle = from?.stop_code !== undefined ? map?.get(from.stop_code)?.name ?? null : fromName;
    }
    let claim = null;
    const out = await use(body.link, body.grant, at, (current) => {
      if (!current.allow?.alerts || !current.alertToken) return { out: { sent: false, reason: "alerts_off" } };
      if (!current.caps?.includes("trip")) return { out: { sent: false, reason: "app_update" } };
      const counters = charge(current.counters, "alert", at);
      if (!counters) return { out: { sent: false, reason: "rate_limited" } };
      claim = { before: current.counters?.alert ?? null, token: current.alertToken, environment: current.environment, client: current.clients[body.grant].name ?? "" };
      return { out: { claimed: true }, record: { ...current, counters } };
    });
    if (!out.claimed) return out;
    const push = tripPush({ link: body.link, from, to, fromName: fromTitle, toName: toTitle, client: claim.client, now: at });
    const apns = makeAPNs();
    let sent;
    try {
      sent = await apns.send({ token: claim.token, environment: claim.environment, pushType: "alert", priority: 10, headers: push.headers, payload: push.payload, timeout: ALERT_TIMEOUT });
    } catch {
      sent = { status: 0, reason: "error" };
    } finally {
      apns.close();
    }
    log.info?.(`aiLink trip APNs ${sent.status} ${sent.reason ?? ""}`.trim());
    if (sent.status === 200) return { sent: true };
    await giveBack(body.link, body.grant, "alert", at, claim.before);
    if (isGone(sent)) {
      await mutate(body.link, (current) => (current.alertToken === claim.token ? { out: true, record: { ...current, alertToken: null } } : { out: null }));
      return { sent: false, reason: "alerts_off" };
    }
    return { sent: false, reason: "unavailable" };
  }

  async function trainStatusTool(body, at) {
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    let raw = trainCache && at - trainCache.at < TRAIN_CACHE ? trainCache.body : null;
    if (!raw) {
      try {
        raw = await lta.guard(() => fetchTrainAlerts());
      } catch (error) {
        if (!error?.busy) log.warn?.(`aiLink ${/LTA \d+/.exec(String(error?.message))?.[0] ?? "train feed unavailable"}`);
        return { error: error?.busy ? "busy" : "unavailable" };
      }
      trainCache = { at, body: raw };
    }
    const status = trainStatus(raw);
    return status ? { ...status, as_of: at } : { error: "unavailable" };
  }

  async function trainCrowdTool(body, at) {
    const query = body.station;
    if (typeof query !== "string" || !STATION_QUERY.test(query.trim())) return { error: "invalid", field: "station" };
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const codes = stationCodes(query);
    if (!codes) return { error: "unknown_station" };
    if (!crowdForecasts) return { error: "unavailable" };
    const today = sgDay(at);
    const found = [];
    for (const code of codes) {
      const line = forecastLine(code);
      if (!line) continue;
      const entry = (await crowdForecasts().child(line).get()).val();
      if (!entry?.body || entry.day !== today) continue;
      const slots = crowdSlots(entry.body, code, at);
      if (slots) found.push({ code, line, slots });
    }
    return found.length ? { station: stationName(codes[0]), stations: found } : { error: "unavailable" };
  }

  async function serviceRouteTool(body, at) {
    const invalid = serviceArgs(body);
    if (invalid) return invalid;
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const map = await loadStops();
    if (!map || map.servicesKnown === false) return { error: "unavailable" };
    return routeFor(map, body.service) ?? { error: "unknown_service" };
  }

  async function serviceHoursTool(body, at) {
    const invalid = stopArgs(body);
    if (invalid) return invalid;
    if (body.service !== undefined && body.service !== null && !SERVICE.test(body.service)) return { error: "invalid", field: "service" };
    const service = body.service ?? null;
    const out = await readCharge(body.link, body.grant, at, () => ({ ok: true }));
    if (!out.ok) return out;
    const map = await loadStops();
    const stop = map?.get(body.stop_code) ?? null;
    const rows = hoursFor(hours(), body.stop_code, service);
    if (!rows.length) {
      if (!map) return { error: "unavailable" };
      if (!stop) return { error: "unknown_stop" };
      if (map.servicesKnown === false) return { error: "unavailable" };
      if (service && !stop.services.includes(service)) return { error: "unknown_service" };
      if (stop.services.length) return { error: "hours_unknown" };
    }
    return { stop_code: body.stop_code, stop_name: stop?.name ?? body.stop_code, services: rows };
  }

  const operations = {
    "pairing.create": createPairing,
    "pairing.status": pairingStatus,
    "pairing.redeem": redeem,
    "grant.created": grantCreated,
    "grant.removed": grantRemoved,
    "tool.list_favourites": listFavourites,
    "tool.find_stops": findStopsTool,
    "tool.plan_trip": planTripTool,
    "tool.get_arrivals": getArrivals,
    "tool.get_train_status": trainStatusTool,
    "tool.get_train_crowd": trainCrowdTool,
    "tool.get_service_route": serviceRouteTool,
    "tool.get_service_hours": serviceHoursTool,
    "tool.open_trip_on_phone": openTrip,
    "tool.send_leave_alert": sendLeaveAlert,
    "tool.start_live_activity": startLive,
    "tool.set_leave_reminder": setReminder,
    "tool.list_leave_reminders": listReminders,
    "tool.delete_leave_reminder": deleteReminder,
  };

  async function internal(request, response, at) {
    const raw = request.rawBody ?? Buffer.alloc(0);
    if (!verified(request.headers?.["x-ai-signature"], secret(), raw, at)) return response.status(401).send("unauthorized");
    if (request.method !== "POST") return response.status(405).end();
    if (raw.length > MAX_BODY) return response.status(413).send("too large");
    let body;
    try {
      body = JSON.parse(Buffer.from(raw).toString("utf8"));
    } catch {
      return response.status(400).send("bad request");
    }
    if (typeof body?.op !== "string" || !Object.hasOwn(operations, body.op)) return response.status(400).send("bad request");
    if (REMINDER_OPS.includes(body.op) && !reminders()) return response.json({ error: "unavailable" });
    if (body.op.startsWith("tool.") && !LINK.test(body.link ?? "")) return response.json(UNLINKED);
    return response.json(await operations[body.op](body, at));
  }

  return async (request, response) => {
    try {
      if (request.headers?.["x-ai-signature"] !== undefined) return await internal(request, response, now());
      return await app(request, response);
    } catch (error) {
      log.error?.(`aiLink failed ${error?.code ?? error?.name ?? ""}`.trim());
      return response.status(500).send("failed");
    }
  };
}

module.exports = { PRO_GRACE, OWNER_LINKS, proEnded, makeAILinkHandler, makeRevoke, sweep, dropIndex, markUsed, leavePush, charge, refund, shared, favouritesFrom, signature, verified, alive, LINK_LIFETIME };
