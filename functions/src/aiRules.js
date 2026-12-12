const { arrivals } = require("./state");
const { inPool } = require("./poller");
const { isGone } = require("./apns");
const { alive, shared, leavePush, dropIndex, markUsed } = require("./aiLink");

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY = 24 * 3600 * 1000;
const SINGAPORE = 8 * 3600 * 1000;
const MAX_WINDOW = 60;
const MAX_RULES = 500;
const MAX_STOPS = 40;
const LTA_CONCURRENCY = 8;
const ALERT_TIMEOUT = 5000;
const SLACK = 2;
const PRO_GRACE = 7 * DAY;
const PARKED = "~";

function singapore(at) {
  const date = new Date(at + SINGAPORE);
  return { day: date.toISOString().slice(0, 10), weekday: DAYS[(date.getUTCDay() + 6) % 7], minute: date.getUTCHours() * 60 + date.getUTCMinutes() };
}

const clock = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const minuteOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function live(rule, sg) {
  return Array.isArray(rule?.days) && rule.days.includes(sg.weekday) && TIME.test(rule.from ?? "") && TIME.test(rule.to ?? "")
    && Number.isInteger(rule.walk) && rule.walk >= 1 && minuteOf(rule.from) <= sg.minute && sg.minute < minuteOf(rule.to);
}

function fits(time, rule, at) {
  const minutes = Math.floor((time - at) / 60_000);
  return minutes >= rule.walk && minutes <= rule.walk + SLACK;
}

function fitting(board, rule, at) {
  return arrivals(board).find(({ time }) => fits(time, rule, at));
}

const mayRetry = ({ status }) => status === 429 || (status >= 500 && status < 600);

async function pollAIRules({ links, ruleIndex, fetchStop, makeAPNs, now = () => Date.now(), emulated = false, enabled = () => true, log = console, maxRules = MAX_RULES, maxStops = MAX_STOPS }) {
  if (!enabled()) return { skipped: true };
  const at = now();
  const sg = singapore(at);
  const parked = `${PARKED}${sg.day}`;
  const stats = { rules: 0, due: 0, stops: 0, ltaErrors: 0, fired: 0, removed: 0, skipped: 0, failed: 0, retried: 0, parked: 0, unparked: 0, capped: false };

  const earlier = (await ruleIndex().orderByChild("pend").startAt(PARKED).endAt(`${PARKED}${singapore(at - DAY).day}`).limitToFirst(maxRules).get()).val() ?? {};
  await inPool(Object.keys(earlier), LTA_CONCURRENCY, async (id) => {
    const result = await ruleIndex().child(id).transaction((current) => {
      if (current === null) return null;
      return typeof current.pend === "string" && current.pend.startsWith(PARKED) && current.pend < parked && current.lastFired !== sg.day ? { ...current, pend: current.from } : undefined;
    });
    if (result.committed) stats.unparked += 1;
  });

  const listed = (await ruleIndex().orderByChild("pend").startAt(clock(Math.max(0, sg.minute - (MAX_WINDOW - 1)))).endAt(clock(sg.minute)).limitToFirst(maxRules).get()).val() ?? {};
  stats.rules = Object.keys(listed).length;
  if (stats.rules >= maxRules) {
    stats.capped = true;
    log.warn?.(`aiRules capped at ${maxRules} rules`);
  }
  const byStop = new Map();
  const idle = [];
  for (const [id, rule] of Object.entries(listed)) {
    if (rule?.lastFired === sg.day || !live(rule, sg) || typeof rule.stop !== "string") {
      idle.push(id);
      continue;
    }
    stats.due += 1;
    if (!byStop.has(rule.stop)) byStop.set(rule.stop, []);
    byStop.get(rule.stop).push([id, rule]);
  }
  await inPool(idle, LTA_CONCURRENCY, async (id) => {
    const result = await ruleIndex().child(id).transaction((current) => (current === null ? null : current.pend === parked ? undefined : { ...current, pend: parked }));
    if (result.committed) stats.parked += 1;
  });
  let stops = [...byStop.keys()];
  if (stops.length > maxStops) {
    const start = sg.minute % stops.length;
    stops = [...stops.slice(start), ...stops.slice(0, start)].slice(0, maxStops);
    stats.capped = true;
    log.warn?.(`aiRules capped at ${maxStops} stops`);
  }
  stats.stops = stops.length;

  let apns = null;
  const deadLinks = new Set();

  async function dropRule(id, link) {
    await links().child(link).transaction((current) => {
      if (current === null) return null;
      if (!current.rules?.[id]) return undefined;
      const rest = Object.fromEntries(Object.entries(current.rules).filter(([key]) => key !== id));
      return { ...current, rules: Object.keys(rest).length ? rest : null };
    });
    await dropIndex(ruleIndex, [id]);
    stats.removed += 1;
  }

  async function verify(id, rule) {
    const record = (await links().child(rule.link).get()).val();
    if (!alive(record, at) || !record.clients?.[rule.grant]) {
      await dropRule(id, rule.link);
      return null;
    }
    if (!record.rules?.[id]) {
      await dropIndex(ruleIndex, [id]);
      stats.removed += 1;
      return null;
    }
    const info = shared(record, rule.stop, rule.service);
    if (!info) {
      await dropRule(id, rule.link);
      return null;
    }
    const pro = emulated || (Boolean(record.owner) && (record.proUntil == null || record.proUntil + PRO_GRACE > at));
    if (!record.allow?.alerts || !record.alertToken || !pro) return false;
    return { record, info };
  }

  function giveBack(id, before) {
    return ruleIndex().child(id).transaction((current) => (current === null ? null : current.lastFired === sg.day ? { ...current, lastFired: before, pend: current.from } : undefined));
  }

  async function handle(id, rule, services) {
    const board = services.find((service) => service.ServiceNo === rule.service);
    if (!fitting(board, rule, at) || deadLinks.has(rule.link)) return;
    const checked = await verify(id, rule);
    if (checked === null) return;
    if (checked === false) {
      stats.skipped += 1;
      return;
    }
    apns ??= makeAPNs();
    const early = now();
    const bus = fitting(board, rule, early);
    if (!bus) return;
    const push = leavePush({ link: rule.link, service: rule.service, stopCode: rule.stop, stopName: checked.info.name, minutes: Math.floor((bus.time - early) / 60_000), walk: rule.walk, client: checked.record.clients[rule.grant].name ?? "", eta: bus.time, now: early });

    let before = null;
    let claimed = false;
    await ruleIndex().child(id).transaction((current) => {
      claimed = false;
      if (current === null) return null;
      if (current.lastFired === sg.day) return undefined;
      claimed = true;
      before = current.lastFired ?? null;
      return { ...current, lastFired: sg.day, pend: parked };
    });
    if (!claimed) return;

    if (!fits(bus.time, rule, now())) {
      await giveBack(id, before);
      stats.retried += 1;
      return;
    }
    const again = await verify(id, rule);
    if (again === null) return;
    if (again === false) {
      await giveBack(id, before);
      stats.skipped += 1;
      return;
    }
    let sent;
    try {
      sent = await apns.send({ token: again.record.alertToken, environment: again.record.environment, pushType: "alert", priority: 10, headers: push.headers, payload: push.payload, timeout: ALERT_TIMEOUT });
    } catch {
      sent = { status: 0, reason: "error" };
    }
    if (sent.status === 200) {
      stats.fired += 1;
      await markUsed(links, rule.link, at).catch(() => {});
      return;
    }
    stats.failed += 1;
    if (isGone(sent)) {
      deadLinks.add(rule.link);
      await links().child(rule.link).transaction((current) => (current === null ? null : current.alertToken === again.record.alertToken ? { ...current, alertToken: null } : undefined));
    } else if (mayRetry(sent)) {
      await giveBack(id, before);
      stats.retried += 1;
    }
  }

  try {
    await inPool(stops, LTA_CONCURRENCY, async (stop) => {
      let services;
      try {
        services = await fetchStop(stop);
      } catch (error) {
        stats.ltaErrors += 1;
        log.warn?.(`aiRules ${/LTA \d+/.exec(String(error?.message))?.[0] ?? "LTA unavailable"}`);
        return;
      }
      for (const [id, rule] of byStop.get(stop)) {
        try {
          await handle(id, rule, services);
        } catch (error) {
          stats.failed += 1;
          log.warn?.(`aiRules rule failed ${error?.code ?? error?.name ?? ""}`.trim());
        }
      }
    });
  } finally {
    apns?.close();
  }
  return stats;
}

module.exports = { pollAIRules, singapore, live, fitting, fits };
