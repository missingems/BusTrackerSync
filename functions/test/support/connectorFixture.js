const { NOW, LINK, GRANT, putBody, linked, setup, forecastBody } = require("./aiHarness");
const { LEVEL_NAMES, FREE_BUS } = require("../../src/aiTools");

const alertBody = (free) => ({ value: { Status: 2, AffectedSegments: [{ Line: "NEL", Direction: "Punggol", Stations: "NE1,NE3,NE4,NE5,NE6", FreePublicBus: free }] } });
const FREE_TEXT = { none: "", some_stations: "NE1,NE3", island_wide: "Free bus rides island-wide" };

const TOOLS = {
  "tool.list_favourites": {},
  "tool.find_stops": { query: "orchard" },
  "tool.plan_trip": { from: { stop_code: "09037" }, to: { stop_code: "22222" } },
  "tool.get_arrivals": { stop_code: "09037" },
  "tool.send_leave_alert": { stop_code: "09037", service: "14" },
  "tool.start_live_activity": { stop_code: "09037", service: "14" },
  "tool.get_train_status": {},
  "tool.get_train_crowd": { station: "NS24" },
  "tool.get_service_route": { service: "14" },
  "tool.get_service_hours": { stop_code: "09037" },
  "tool.open_trip_on_phone": { to: { stop_code: "22222" } },
  "tool.set_leave_reminder": { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30", walk_minutes: 5 },
  "tool.list_leave_reminders": {},
  "tool.delete_leave_reminder": { id: "rule1" },
};

const BAD = {
  "tool.find_stops": { query: "" },
  "tool.plan_trip": { from: { stop_code: "9" }, to: { stop_code: "22222" } },
  "tool.get_arrivals": { stop_code: "9" },
  "tool.send_leave_alert": { stop_code: "9", service: "14" },
  "tool.start_live_activity": { stop_code: "9", service: "14" },
  "tool.get_train_crowd": { station: "" },
  "tool.get_service_route": { service: "toolong1" },
  "tool.get_service_hours": { stop_code: "9" },
  "tool.open_trip_on_phone": { to: { lat: 1, lon: 1 } },
  "tool.set_leave_reminder": { stop_code: "09037", service: "14", days: [], from: "07:00", to: "07:30" },
  "tool.delete_leave_reminder": { id: "bad id!" },
};

const NIGHT_HOURS = { "09037": { 14: [330, 1425, 340, 1420, 350, 1410], 51: [11, 29, 3, 20, -1, -1], 99: [-1, -1, -1, -1, -1, -1], 174: [360, 30, -1, -1, 400, 1380] } };

function add(out, op, value) {
  (out[op] ??= []);
  const text = JSON.stringify(value);
  if (!out[op].some((existing) => JSON.stringify(existing) === text)) out[op].push(value);
}

async function build() {
  const out = {};
  const call = async (context, op, extra = {}) => context.tool(op, { ...TOOLS[op], ...extra });

  for (const op of Object.keys(TOOLS)) {
    const context = await linked({ hours: NIGHT_HOURS });
    if (op === "tool.delete_leave_reminder") await call(context, "tool.set_leave_reminder");
    add(out, op, await call(context, op));
  }

  for (const free of FREE_BUS) {
    const context = await linked();
    context.state.alerts = alertBody(FREE_TEXT[free]);
    add(out, "tool.get_train_status", await call(context, "tool.get_train_status"));
  }
  {
    const context = await linked();
    context.state.alerts = { value: { Status: 1 } };
    add(out, "tool.get_train_status", await call(context, "tool.get_train_status"));
  }

  {
    const context = await linked();
    const day = "2026-12-22";
    const levels = ["l", "m", "h"];
    const body = JSON.stringify({ value: [{ Date: day, Stations: [{ Station: "NS24", Interval: levels.map((level, i) => ({ Start: `${day}T${String(10 + i).padStart(2, "0")}:00:00+08:00`, CrowdLevel: level })) }] }] });
    await context.data.crowd.child("NSL").set({ day, body, fetchedAt: NOW });
    const result = await call(context, "tool.get_train_crowd");
    const seen = new Set(result.stations.flatMap((station) => station.slots.map((slot) => slot.level)));
    for (const level of LEVEL_NAMES) if (!seen.has(level)) throw new Error(`fixture lacks crowd level ${level}`);
    add(out, "tool.get_train_crowd", result);
    const interchange = await call(context, "tool.get_train_crowd", { station: "Dhoby Ghaut" });
    add(out, "tool.get_train_crowd", interchange);
  }

  {
    const context = await linked({ hours: NIGHT_HOURS });
    add(out, "tool.get_service_hours", await call(context, "tool.get_service_hours", { service: "51" }));
    add(out, "tool.get_service_hours", await call(context, "tool.get_service_hours", { service: "99" }));
    add(out, "tool.get_arrivals", await call(context, "tool.get_arrivals", { services: ["14"] }));
  }

  {
    const context = await linked();
    add(out, "tool.open_trip_on_phone", await call(context, "tool.open_trip_on_phone", { from: { lat: 1.304, lon: 103.832 }, to: { lat: 1.28, lon: 103.85 }, to_name: "Marina Bay", from_name: "Orchard" }));
    const off = await linked();
    await off.call("PUT", putBody({ allow: { alerts: false, live: true } }));
    add(out, "tool.open_trip_on_phone", await call(off, "tool.open_trip_on_phone"));
    add(out, "tool.send_leave_alert", await call(off, "tool.send_leave_alert"));
    add(out, "tool.start_live_activity", await call(off, "tool.start_live_activity"));
    const old = await linked();
    await old.call("PUT", putBody({ caps: undefined }));
    add(out, "tool.open_trip_on_phone", await call(old, "tool.open_trip_on_phone"));
    const failing = await linked();
    failing.state.push = { status: 500, reason: "InternalServerError" };
    add(out, "tool.open_trip_on_phone", await call(failing, "tool.open_trip_on_phone"));
    add(out, "tool.send_leave_alert", await call(failing, "tool.send_leave_alert"));
  }

  for (const [op, bad] of Object.entries(BAD)) {
    const context = await linked();
    add(out, op, await call(context, op, bad));
  }

  for (const op of Object.keys(TOOLS)) {
    const revoked = await linked();
    await revoked.internal({ op: "grant.removed", link: LINK, grant: GRANT });
    add(out, op, await call(revoked, op));

    const ended = await linked();
    ended.data.links.data[LINK].proUntil = NOW - 8 * 24 * 3_600_000;
    add(out, op, await call(ended, op));

    const limited = await linked();
    limited.data.links.data[LINK].counters = { reads: { b: Math.floor(NOW / 3_600_000), n: 60, at: NOW }, alert: { b: Math.floor((NOW + 8 * 3_600_000) / 86_400_000), n: 8, at: NOW - 1000 }, live: { b: Math.floor((NOW + 8 * 3_600_000) / 86_400_000), n: 6, at: NOW - 1000 }, rules: { b: Math.floor((NOW + 8 * 3_600_000) / 86_400_000), n: 20, at: NOW - 1000 } };
    add(out, op, await call(limited, op));

    const down = await linked();
    down.state.lta = "down";
    down.state.train = "down";
    add(out, op, await call(down, op));
  }

  {
    const small = setup({ limit: 0 });
    await small.call("PUT", putBody());
    await small.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
    for (const op of ["tool.get_arrivals", "tool.get_train_status", "tool.send_leave_alert", "tool.start_live_activity"]) add(out, op, await call(small, op));
  }

  {
    const context = await linked({ hours: NIGHT_HOURS });
    add(out, "tool.get_service_hours", await call(context, "tool.get_service_hours", { stop_code: "83139" }));
    add(out, "tool.get_service_hours", await call(context, "tool.get_service_hours", { service: "36" }));
    add(out, "tool.get_service_hours", await call(context, "tool.get_service_hours", { stop_code: "77777" }));
    add(out, "tool.get_service_route", await call(context, "tool.get_service_route", { service: "NR9" }));
    add(out, "tool.get_train_crowd", await call(context, "tool.get_train_crowd", { station: "Nowhere Central" }));
  }

  return JSON.parse(JSON.stringify(out));
}

module.exports = { build, TOOLS };
