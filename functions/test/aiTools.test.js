const test = require("node:test");
const assert = require("node:assert/strict");
const { NOW, LINK, SECRET, GRANT, HOUR, TOKEN, putBody, setup, linked } = require("./support/aiHarness");
const { clientIp } = require("../src/clientIp");
const { makeLtaGate } = require("../src/aiLimit");
const { memoryRef } = require("./support/memory-ref");
const { sweep, PRO_GRACE } = require("../src/aiLink");

const DAY = 24 * HOUR;
const hourBucket = Math.floor(NOW / HOUR);
const dayBucket = Math.floor((NOW + 8 * HOUR) / DAY);
const full = (counters) => ({ ...counters });

const TOOLS = [
  { op: "tool.list_favourites", args: {}, valid: (r) => r.shared === true && r.folders[0].name === "Home", limit: "reads" },
  { op: "tool.find_stops", args: { query: "orchard" }, bad: { query: "" }, valid: (r) => r.stops.length > 0, limit: "reads" },
  { op: "tool.plan_trip", args: { from: { stop_code: "09037" }, to: { stop_code: "22222" } }, bad: { from: { stop_code: "9" } }, valid: (r) => r.options.some((o) => o.service === "14"), limit: "reads" },
  { op: "tool.get_arrivals", args: { stop_code: "09037" }, bad: { stop_code: "9" }, valid: (r) => r.services.length === 3, limit: "reads" },
  { op: "tool.send_leave_alert", args: { stop_code: "09037", service: "14" }, bad: { service: "toolong1" }, valid: (r) => r.sent === true, limit: "alert" },
  { op: "tool.start_live_activity", args: { stop_code: "09037", service: "14" }, bad: { stop_code: "x" }, valid: (r) => ["started", "off", "no_bus", "unavailable"].includes(r.state) && r.state !== "rate_limited", limit: "live" },
  { op: "tool.set_leave_reminder", args: { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30", walk_minutes: 5 }, bad: { days: [] }, valid: (r) => typeof r.id === "string", limit: "rules" },
  { op: "tool.list_leave_reminders", args: {}, valid: (r) => Array.isArray(r.reminders), limit: "reads" },
  { op: "tool.delete_leave_reminder", args: { id: "rule1" }, bad: { id: "bad id!" }, valid: (r) => typeof r.deleted === "boolean", limit: "rules" },
  { op: "tool.get_train_status", args: {}, valid: (r) => r.status === "disrupted", limit: "reads" },
  { op: "tool.get_train_crowd", args: { station: "NS24" }, bad: { station: "" }, valid: (r) => r.stations.length === 1, limit: "reads" },
  { op: "tool.get_service_route", args: { service: "14" }, bad: { service: "toolong1" }, valid: (r) => r.directions.length === 2, limit: "reads" },
  { op: "tool.get_service_hours", args: { stop_code: "09037" }, bad: { stop_code: "9" }, valid: (r) => r.services.length === 2, limit: "reads" },
  { op: "tool.open_trip_on_phone", args: { to: { stop_code: "22222" } }, bad: { to: { lat: 1, lon: 1 } }, valid: (r) => r.sent === true, limit: "alert" },
];

const exhausted = (kind) => {
  if (kind === "reads") return { reads: { b: hourBucket, n: 60, at: NOW } };
  if (kind === "alert") return { alert: { b: dayBucket, n: 1, at: NOW - 1000 } };
  if (kind === "live") return { live: { b: dayBucket, n: 6, at: NOW - 1000 } };
  return { rules: { b: dayBucket, n: 20, at: NOW - 1000 } };
};

const refused = (r) => r?.error === "rate_limited" || r?.reason === "rate_limited" || r?.state === "rate_limited";

for (const entry of TOOLS) {
  const name = entry.op.slice(5);

  test(`${name}: a valid call works`, async () => {
    const context = await linked();
    if (entry.op === "tool.delete_leave_reminder") await context.tool("tool.set_leave_reminder", TOOLS.find((t) => t.op === "tool.set_leave_reminder").args);
    const result = await context.tool(entry.op, entry.args);
    assert.ok(entry.valid(result), JSON.stringify(result));
  });

  if (entry.bad) {
    test(`${name}: invalid arguments are refused with invalid`, async () => {
      const context = await linked();
      const result = await context.tool(entry.op, { ...entry.args, ...entry.bad });
      assert.equal(result.error, "invalid", JSON.stringify(result));
      assert.equal(context.pushes.length, 0);
    });
  }

  test(`${name}: over the limit is refused`, async () => {
    const context = await linked();
    context.data.links.data[LINK].counters = exhausted(entry.limit);
    const result = await context.tool(entry.op, entry.args);
    assert.ok(refused(result), JSON.stringify(result));
    assert.equal(context.pushes.length, 0);
  });

  test(`${name}: a revoked link or grant is unlinked`, async () => {
    const context = await linked();
    await context.internal({ op: "grant.removed", link: LINK, grant: GRANT });
    assert.deepEqual(await context.tool(entry.op, entry.args), { error: "unlinked" });
    const gone = await linked();
    delete gone.data.links.data[LINK];
    assert.deepEqual(await gone.tool(entry.op, entry.args), { error: "unlinked" });
    assert.equal(gone.pushes.length, 0);
  });

  test(`${name}: ended Pro is refused after the grace period and works inside it`, async () => {
    const context = await linked();
    context.data.links.data[LINK].proUntil = NOW - PRO_GRACE - 1000;
    const result = await context.tool(entry.op, entry.args);
    assert.deepEqual(result, { error: "pro_ended" });
    assert.equal(context.pushes.length, 0);
    context.data.links.data[LINK].proUntil = NOW - PRO_GRACE + 60_000;
    if (entry.op === "tool.delete_leave_reminder") await context.tool("tool.set_leave_reminder", TOOLS.find((t) => t.op === "tool.set_leave_reminder").args);
    assert.notEqual((await context.tool(entry.op, entry.args)).error, "pro_ended");
    context.data.links.data[LINK].proUntil = null;
    assert.notEqual((await context.tool(entry.op, entry.args)).error, "pro_ended");
  });
}

test("a Pro that was renewed and synced works again", async () => {
  const context = await linked();
  context.data.links.data[LINK].proUntil = NOW - PRO_GRACE - 1000;
  assert.deepEqual(await context.tool("tool.list_favourites"), { error: "pro_ended" });
  context.state.status = async () => ({ owner: "owner1", expires: NOW + 30 * DAY });
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  assert.equal(context.record().proUntil, NOW + 30 * DAY);
  assert.equal((await context.tool("tool.list_favourites")).shared, true);
});

test("a link that has ended Pro is not deleted", async () => {
  const context = await linked();
  context.data.links.data[LINK].proUntil = NOW - PRO_GRACE - 1000;
  await context.tool("tool.list_favourites");
  assert.ok(context.record());
  assert.equal(context.revokes.length, 0);
});

const LINKS = [1, 2, 3, 4].map((n) => ({ link: `link-${String(n).repeat(36)}`, secret: `secret-${String(n).repeat(40)}`, device: `device-000${n}-abcdefgh` }));
const putFor = (n, extra = {}) => putBody({ link: LINKS[n].link, secret: LINKS[n].secret, device: LINKS[n].device, ...extra });

test("one subscriber can hold three links, the fourth is refused with 422", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) assert.equal((await context.call("PUT", putFor(n))).statusCode, 204);
  const fourth = await context.call("PUT", putFor(3));
  assert.equal(fourth.statusCode, 422);
  assert.deepEqual(fourth.payload, { error: "too_many_links" });
  assert.equal(context.data.links.data[LINKS[3].link], undefined);
  assert.equal(Object.keys(context.data.owners.data.owner1).length, 3);
});

test("a link that already exists can sync at the cap, and another subscriber is not affected", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) await context.call("PUT", putFor(n));
  assert.equal((await context.call("PUT", putFor(0))).statusCode, 204);
  const other = setup({ owner: "owner2" });
  other.data.owners.data.owner1 = { a: NOW };
  assert.equal((await other.call("PUT", putFor(0))).statusCode, 204);
});

test("deleting a link frees its place, and dead links are pruned when the cap is hit", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) await context.call("PUT", putFor(n));
  assert.equal((await context.call("DELETE", { link: LINKS[0].link, secret: LINKS[0].secret })).statusCode, 204);
  assert.equal(Object.keys(context.data.owners.data.owner1).length, 2);
  assert.equal((await context.call("PUT", putFor(3))).statusCode, 204);
  assert.equal((await context.call("PUT", putFor(0))).statusCode, 422);
  delete context.data.links.data[LINKS[1].link];
  assert.equal((await context.call("PUT", putFor(0))).statusCode, 204);
  assert.deepEqual(Object.keys(context.data.owners.data.owner1).sort(), [LINKS[0].link, LINKS[2].link, LINKS[3].link].sort());
});

test("a link that expired is pruned and the sweep frees its place", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) await context.call("PUT", putFor(n));
  context.clock.at += 91 * DAY;
  const keep = context.data.links.data[LINKS[0].link];
  keep.updatedAt = context.clock.at;
  await sweep({ links: () => context.data.links, pairings: () => context.data.pairings, ruleIndex: () => context.data.rules, owners: () => context.data.owners, revoke: async () => {}, now: () => context.clock.at, log: { warn() {} } });
  assert.deepEqual(Object.keys(context.data.owners.data.owner1), [LINKS[0].link]);
});

test("a PUT that is refused does not use up a place", async () => {
  const context = setup();
  await context.call("PUT", putFor(0));
  assert.equal((await context.call("PUT", putFor(0, { secret: `other-${"y".repeat(40)}` }))).statusCode, 404);
  context.state.status = async () => ({ owner: null, expires: null });
  assert.equal((await context.call("PUT", putFor(1))).statusCode, 403);
  context.state.status = null;
  assert.deepEqual(Object.keys(context.data.owners.data.owner1), [LINKS[0].link]);
});

test("caps are validated and stored, and open_trip_on_phone needs the trip cap", async () => {
  const context = setup();
  for (const caps of ["trip", ["nope"], [1], Array(9).fill("trip")]) assert.equal((await context.call("PUT", putBody({ caps }))).statusCode, 400, JSON.stringify(caps));
  assert.equal((await context.call("PUT", putBody({ caps: undefined }))).statusCode, 204);
  assert.equal(context.record().caps, null);
  assert.equal((await context.call("PUT", putBody({ caps: [] }))).statusCode, 204);
  assert.equal(context.record().caps, null);
  await context.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
  assert.deepEqual(await context.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } }), { sent: false, reason: "app_update" });
  assert.equal(context.pushes.length, 0);
  assert.equal((await context.call("PUT", putBody({ caps: ["trip", "trip"] }))).statusCode, 204);
  assert.deepEqual(context.record().caps, ["trip"]);
  assert.equal((await context.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } })).sent, true);
});

test("open_trip_on_phone sends one push with the trip in the payload and no web address", async () => {
  const context = await linked();
  const result = await context.tool("tool.open_trip_on_phone", { from: { lat: 1.304, lon: 103.832 }, to: { stop_code: "22222" }, from_name: "Orchard", to_name: "Toa Payoh" });
  assert.deepEqual(result, { sent: true });
  assert.equal(context.pushes.length, 1);
  const push = context.pushes[0];
  assert.equal(push.token, TOKEN);
  assert.deepEqual(push.payload.aiTrip, { from: "1.30400,103.83200", to: "22222", toName: "Aft Orchard Rd", fromName: "Orchard" });
  assert.equal(push.payload.aps.alert["title-loc-key"], "AITripTitle");
  assert.deepEqual(push.payload.aps.alert["title-loc-args"], ["Aft Orchard Rd"]);
  assert.equal(push.payload.aps.alert["loc-key"], "AITripBody");
  assert.equal(push.payload.aps.alert["subtitle-loc-args"][0], "Claude");
  assert.ok(!JSON.stringify(push).includes("http"));
  assert.deepEqual(Object.keys(push.payload).sort(), ["aiTrip", "aps"]);
  assert.deepEqual(Object.keys(push.payload.aps).sort(), ["alert", "interruption-level", "sound", "thread-id"]);
  assert.equal(push.payload.aps.category, undefined);
  assert.deepEqual(Object.keys(push.payload.aiTrip).sort(), ["from", "fromName", "to", "toName"]);
  assert.match(push.headers["apns-collapse-id"], /^ai-trip-[0-9a-f]{16}$/);
  assert.equal(push.headers["apns-expiration"], String(Math.floor(NOW / 1000) + 3600));
  const plain = await (async () => {
    const other = await linked();
    await other.tool("tool.open_trip_on_phone", { to: { lat: 1.28, lon: 103.85 } });
    return other.pushes[0].payload;
  })();
  assert.equal(plain.aps.alert["title-loc-key"], "AITripTitlePlain");
  assert.deepEqual(plain.aiTrip, { to: "1.28000,103.85000" });
});

test("open_trip_on_phone shares the alert limit, gives it back on failure and respects the alerts switch", async () => {
  const context = await linked();
  assert.equal((await context.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } })).sent, true);
  assert.deepEqual(await context.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } }), { sent: false, reason: "rate_limited" });
  assert.deepEqual(await context.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "rate_limited" });
  const failing = await linked();
  failing.state.push = { status: 500, reason: "InternalServerError" };
  assert.deepEqual(await failing.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } }), { sent: false, reason: "unavailable" });
  failing.state.push = { status: 200, reason: null };
  assert.equal((await failing.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } })).sent, true);
  const gone = await linked();
  gone.state.push = { status: 410, reason: "Unregistered" };
  assert.deepEqual(await gone.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } }), { sent: false, reason: "alerts_off" });
  assert.equal(gone.record().alertToken, null);
  const off = await linked();
  assert.equal((await off.call("PUT", putBody({ allow: { alerts: false, live: true } }))).statusCode, 204);
  assert.deepEqual(await off.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" } }), { sent: false, reason: "alerts_off" });
  assert.equal(off.pushes.length, 0);
});

test("open_trip_on_phone checks places and names", async () => {
  const context = await linked();
  const bad = [
    { to: { stop_code: "99999" } },
    { to: { stop_code: "22222" }, from: { stop_code: "1" } },
    { to: { stop_code: "22222" }, to_name: "x".repeat(61) },
    { to: { stop_code: "22222" }, to_name: "a\u0000b" },
    { to: { stop_code: "22222" }, from_name: 5 },
    { to: { lat: 91, lon: 0 } },
    { to: { lat: 1.3, lon: 103.8, extra: 1 } },
    {},
  ];
  for (const body of bad) {
    const result = await context.tool("tool.open_trip_on_phone", body);
    assert.ok(result.error === "invalid" || result.error === "unknown_stop", JSON.stringify([body, result]));
  }
  assert.equal(context.pushes.length, 0);
});

test("removeReminder deletes one reminder from the app and its index entry", async () => {
  const context = await linked();
  const a = (await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30", walk_minutes: 5 })).id;
  const b = (await context.tool("tool.set_leave_reminder", { stop_code: "09037", service: "174", days: ["tue"], from: "07:00", to: "07:30", walk_minutes: 5 })).id;
  const send = (body) => context.call("POST", { link: LINK, secret: SECRET, action: "removeReminder", ...body });
  assert.equal((await send({ id: a })).statusCode, 204);
  assert.deepEqual(Object.keys(context.record().rules), [b]);
  assert.equal(context.data.rules.data[a], undefined);
  assert.ok(context.data.rules.data[b]);
  assert.equal((await send({ id: "nothere" })).statusCode, 204);
  assert.deepEqual(Object.keys(context.record().rules), [b]);
  assert.equal((await send({ id: "bad id!" })).statusCode, 400);
  assert.equal((await send({})).statusCode, 400);
  assert.equal((await context.call("POST", { link: LINK, secret: `wrong-${"y".repeat(40)}`, action: "removeReminder", id: b })).statusCode, 404);
  assert.equal((await send({ id: b })).statusCode, 204);
  assert.equal(context.record().rules, null);
  const status = (await context.call("POST", { link: LINK, secret: SECRET, action: "status" })).payload;
  assert.deepEqual(status.rules, []);
});

test("the shared LTA limit answers busy when full, then recovers next minute", async () => {
  const context = await linked();
  context.lta = null;
  const small = setup({ limit: 2 });
  await small.call("PUT", putBody());
  await small.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
  assert.equal((await small.tool("tool.get_arrivals", { stop_code: "09037" })).stop_code, "09037");
  assert.equal((await small.tool("tool.get_arrivals", { stop_code: "83139" })).stop_code, "83139");
  assert.deepEqual((await small.tool("tool.get_arrivals", { stop_code: "01012" })), { error: "busy" });
  assert.deepEqual(await small.tool("tool.get_train_status"), { error: "busy" });
  assert.equal((await small.tool("tool.get_arrivals", { stop_code: "09037" })).stop_code, "09037");
  assert.equal(small.fetches.length, 2);
  small.clock.at += 60_000;
  assert.equal((await small.tool("tool.get_arrivals", { stop_code: "01012" })).stop_code, "01012");
});

test("a busy answer leaves the alert and live tools without a charge for the alert counter", async () => {
  const small = setup({ limit: 0 });
  await small.call("PUT", putBody());
  await small.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" });
  assert.deepEqual(await small.tool("tool.send_leave_alert", { stop_code: "09037", service: "14" }), { sent: false, reason: "unavailable" });
  assert.equal(small.record().counters?.alert, undefined);
  assert.equal(small.pushes.length, 0);
});

test("after LTA refuses, connector reads stop for three minutes", async () => {
  const context = await linked();
  context.state.lta = "refused";
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "09037" }), { error: "unavailable" });
  context.state.lta = "ok";
  context.clock.at += 60_000;
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "83139" }), { error: "busy" });
  assert.equal(context.fetches.length, 1);
  context.clock.at += 3 * 60_000;
  assert.equal((await context.tool("tool.get_arrivals", { stop_code: "83139" })).stop_code, "83139");
  context.state.lta = "down";
  context.clock.at += 60_000;
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "01012" }), { error: "unavailable" });
  context.state.lta = "ok";
  assert.equal((await context.tool("tool.get_arrivals", { stop_code: "01012" })).stop_code, "01012");
});

test("the gate fails closed when the counter cannot be read, and logs the count", async () => {
  const logs = [];
  const broken = makeLtaGate({ store: () => ({ child: () => ({ transaction: async () => { throw new Error("db down"); } }) }), log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
  await assert.rejects(broken.guard(async () => "read"), (error) => error.busy === true);
  const data = memoryRef({}, { nullFirst: true });
  const gate = makeLtaGate({ store: () => data, now: () => NOW, limit: 10, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
  for (let i = 0; i < 10; i += 1) assert.equal(await gate.guard(async () => i), i);
  await assert.rejects(gate.guard(async () => 1), (error) => error.busy === true);
  assert.ok(logs.some((line) => /reads this minute 10/.test(line)));
  assert.ok(logs.some((line) => /gate closed/.test(line)));
  assert.equal(data.data["lta:gate"].createdAt, NOW);
});

test("train status reads the live feed once a minute and names the stations", async () => {
  const context = await linked();
  const result = await context.tool("tool.get_train_status");
  assert.equal(result.status, "disrupted");
  assert.deepEqual(result.lines, [{ line: "NEL", direction: "Punggol", from: "HarbourFront", to: "Dhoby Ghaut", stations: 5, free_bus: "some_stations" }]);
  assert.equal(result.as_of, NOW);
  await context.tool("tool.get_train_status");
  assert.equal(context.state.trainReads, 1);
  context.clock.at += 61_000;
  await context.tool("tool.get_train_status");
  assert.equal(context.state.trainReads, 2);
});

test("train status says unavailable, never normal, when the feed is down or refuses", async () => {
  for (const mode of ["down", "refused"]) {
    const context = await linked();
    context.state.train = mode;
    assert.deepEqual(await context.tool("tool.get_train_status"), { error: "unavailable" });
  }
  const context = await linked();
  context.state.train = "refused";
  await context.tool("tool.get_train_status");
  context.clock.at += 61_000;
  context.state.train = "ok";
  assert.deepEqual(await context.tool("tool.get_train_status"), { error: "busy" });
});

test("train crowding gives today's slots from the current half hour, by station name or code", async () => {
  const context = await linked();
  const byCode = await context.tool("tool.get_train_crowd", { station: "ns24" });
  assert.equal(byCode.station, "Dhoby Ghaut");
  assert.deepEqual(byCode.stations, [{ code: "NS24", line: "NSL", slots: [{ start: "2026-12-22T09:00:00+08:00", level: "high" }, { start: "2026-12-22T09:30:00+08:00", level: "low" }] }]);
  const byName = await context.tool("tool.get_train_crowd", { station: "dhoby ghaut" });
  assert.deepEqual(byName.stations.map((row) => row.code), ["NS24"]);
  assert.deepEqual(await context.tool("tool.get_train_crowd", { station: "Nowhere Central" }), { error: "unknown_station" });
  context.clock.at += 24 * HOUR;
  assert.deepEqual(await context.tool("tool.get_train_crowd", { station: "NS24" }), { error: "unavailable" });
});

test("train crowding answers unavailable when the forecast is missing or stale", async () => {
  const context = await linked();
  await context.data.crowd.child("NSL").set({ day: "2026-12-21", body: "{}", fetchedAt: NOW });
  assert.deepEqual(await context.tool("tool.get_train_crowd", { station: "NS24" }), { error: "unavailable" });
  await context.data.crowd.child("NSL").set({ day: "2026-12-22", body: "not json", fetchedAt: NOW });
  assert.deepEqual(await context.tool("tool.get_train_crowd", { station: "NS24" }), { error: "unavailable" });
});

test("a service route lists the ordered stops of each direction with their names", async () => {
  const context = await linked();
  const result = await context.tool("tool.get_service_route", { service: "14" });
  assert.equal(result.service, "14");
  assert.deepEqual(result.directions[0].stops.map((stop) => stop.stop_code), ["09037", "22222"]);
  assert.equal(result.directions[0].stops[0].name, "Orchard Stn");
  assert.deepEqual(result.directions[1].stops.map((stop) => stop.stop_code), ["22222", "09037"]);
  assert.deepEqual(await context.tool("tool.get_service_route", { service: "NR9" }), { error: "unknown_service" });
});

test("first and last bus times come with a next day flag and null for a day with no service", async () => {
  const context = await linked();
  const result = await context.tool("tool.get_service_hours", { stop_code: "09037" });
  assert.deepEqual(result.services.map((row) => row.service), ["14", "174"]);
  assert.deepEqual(result.services[0].weekday, { first: "05:30", last: "23:45", last_next_day: false });
  assert.deepEqual(result.services[1].weekday, { first: "06:00", last: "00:30", last_next_day: true });
  assert.equal(result.services[1].saturday, null);
  assert.equal(result.stop_name, "Orchard Stn");
  assert.deepEqual((await context.tool("tool.get_service_hours", { stop_code: "09037", service: "14" })).services.map((row) => row.service), ["14"]);
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "77777" }), { error: "unknown_stop" });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "09037", service: "99" }), { error: "hours_unknown" });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "09037", service: "36" }), { error: "unknown_service" });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "83139" }), { error: "hours_unknown" });
});

test("get_arrivals charges before it looks the stop up, so unknown stops cost a read", async () => {
  const context = await linked();
  assert.deepEqual(await context.tool("tool.get_arrivals", { stop_code: "77777" }), { error: "unknown_stop" });
  assert.equal(context.record().counters.reads.n, 1);
});

test("the client address is the last forwarded entry, never a value the caller sent first", () => {
  assert.equal(clientIp({ headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9" }, ip: "10.0.0.1" }), "203.0.113.9");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "203.0.113.9" }, ip: "10.0.0.1" }), "203.0.113.9");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "2001:db8::1" } }), "2001:db8::1");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "not-an-address" }, ip: "8.8.8.8" }), "8.8.8.8");
  assert.equal(clientIp({ headers: {}, ip: "8.8.8.8" }), "8.8.8.8");
  assert.equal(clientIp({ headers: {}, ip: "nonsense" }), "unknown");
  assert.equal(clientIp({}), "unknown");
  assert.equal(clientIp(undefined), "unknown");
});

test("the peek limit counts one caller once, whatever the first forwarded value says", async () => {
  const context = setup();
  const ask = async (forwarded) => (await context.call("POST", { action: "peek", request: "nope-" + "n".repeat(24) }, { headers: { "x-forwarded-for": forwarded }, ip: "10.0.0.1" })).statusCode;
  for (let i = 0; i < 30; i += 1) assert.equal(await ask(`${i}.1.1.1, 203.0.113.9`), 404);
  assert.equal(await ask("9.9.9.9, 203.0.113.9"), 429);
  assert.equal(await ask("9.9.9.9, 203.0.113.10"), 404);
});

test("a refusal from LTA pauses every instance through the shared counter, not only the one that saw it", async () => {
  const store = memoryRef({}, { nullFirst: true });
  const clock = { at: NOW };
  const quiet = { info() {}, warn() {} };
  const first = makeLtaGate({ store: () => store, now: () => clock.at, log: quiet });
  const second = makeLtaGate({ store: () => store, now: () => clock.at, log: quiet });
  await assert.rejects(first.guard(async () => { throw new Error("LTA 403 for 09037"); }), /LTA 403/);
  assert.equal(store.data["lta:gate"].until, NOW + 3 * 60_000);
  await assert.rejects(second.guard(async () => "read"), (error) => error.busy === true);
  clock.at += 3 * 60_000 + 1000;
  assert.equal(await second.guard(async () => "read"), "read");
  await assert.rejects(first.guard(async () => { throw new Error("LTA 500 for 09037"); }), /LTA 500/);
  assert.equal(await second.guard(async () => "again"), "again");
});

const REVIEW_HOURS = { "09037": { 14: [330, 1425, 340, 1420, 350, 1410], 51: [11, 29, 3, 20, -1, -1], 99: [-1, -1, -1, -1, -1, -1] } };

test("hours that start and end after midnight are flagged as the next day", async () => {
  const context = await linked({ hours: REVIEW_HOURS });
  const rows = (await context.tool("tool.get_service_hours", { stop_code: "09037" })).services;
  const night = rows.find((row) => row.service === "51");
  assert.deepEqual(night.weekday, { first: "00:11", last: "00:29", last_next_day: true });
  assert.deepEqual(night.saturday, { first: "00:03", last: "00:20", last_next_day: true });
  assert.equal(rows.find((row) => row.service === "14").weekday.last_next_day, false);
});

test("hours that are not known are reported as not known, never as a bus that does not call", async () => {
  const context = await linked({ hours: REVIEW_HOURS });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "09037", service: "174" }), { error: "hours_unknown" });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "83139" }), { error: "hours_unknown" });
  assert.deepEqual(await context.tool("tool.get_service_hours", { stop_code: "09037", service: "36" }), { error: "unknown_service" });
  const unknown = (await context.tool("tool.get_service_hours", { stop_code: "09037", service: "99" })).services[0];
  assert.deepEqual([unknown.weekday, unknown.saturday, unknown.sunday], [null, null, null]);
});

const trip = (body) => ({ to: { stop_code: "22222" }, ...body });

test("open_trip_on_phone names a stop from the catalogue and ignores the name it was given", async () => {
  const context = await linked();
  await context.tool("tool.open_trip_on_phone", { to: { stop_code: "22222" }, from: { stop_code: "09037" }, to_name: "Free money at example", from_name: "Anything" });
  const push = context.pushes[0].payload;
  assert.deepEqual(push.aiTrip, { from: "09037", to: "22222", toName: "Aft Orchard Rd", fromName: "Orchard Stn" });
  assert.deepEqual(push.aps.alert["title-loc-args"], ["Aft Orchard Rd"]);
  const bare = await linked();
  await bare.tool("tool.open_trip_on_phone", { to: { stop_code: "09037" } });
  assert.deepEqual(bare.pushes[0].payload.aps.alert["title-loc-args"], ["Orchard Stn"]);
});

test("open_trip_on_phone accepts plain names for a coordinate and refuses web addresses and hidden characters", async () => {
  const good = ["Marina Bay", "Toa Payoh Hub", "Blk 123 #04-56", "St. Andrew's Rd", "Raffles Place (exit B)", "HarbourFront & Vivo", "Dhoby Ghaut–Bugis", "樟宜机场"];
  for (const name of good) {
    const context = await linked();
    const result = await context.tool("tool.open_trip_on_phone", { to: { lat: 1.28, lon: 103.85 }, to_name: name });
    assert.equal(result.sent, true, name);
    assert.equal(context.pushes[0].payload.aiTrip.toName, name);
  }
  const bad = ["https://evil.test", "http://x.test/a", "visit evil.com now", "www.example.org", "name\u202Eevil", "a\u2066b", "a\u200Bb", "a\nb", "<b>x</b>", "x".repeat(61), "   ", "a/b", "a:b", "a@b", "a%20b", "a_b"];
  for (const name of bad) {
    const context = await linked();
    const result = await context.tool("tool.open_trip_on_phone", { to: { lat: 1.28, lon: 103.85 }, to_name: name });
    assert.deepEqual(result, { error: "invalid", field: "to_name" }, JSON.stringify(name));
    assert.equal(context.pushes.length, 0);
  }
});

test("alert, live and reminder calls charge the per-link limit before any LTA read or catalogue load", async () => {
  const calls = [
    ["tool.send_leave_alert", { stop_code: "09037", service: "14" }, (r) => r.reason === "rate_limited"],
    ["tool.start_live_activity", { stop_code: "09037", service: "14" }, (r) => r.state === "rate_limited"],
    ["tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30", walk_minutes: 5 }, (r) => r.error === "rate_limited"],
  ];
  for (const [op, args, refused] of calls) {
    const context = await linked();
    const loads = context.state.stopLoads;
    context.data.links.data[LINK].counters = { reads: { b: hourBucket, n: 60, at: NOW } };
    const result = await context.tool(op, args);
    assert.ok(refused(result), `${op} ${JSON.stringify(result)}`);
    assert.equal(context.fetches.length, 0, op);
    assert.equal(context.state.stopLoads, loads, op);
    assert.equal(context.pushes.length, 0, op);
  }
});

test("alert, live and reminder calls still work and cost one read each", async () => {
  for (const [op, args] of [
    ["tool.send_leave_alert", { stop_code: "09037", service: "14" }],
    ["tool.start_live_activity", { stop_code: "09037", service: "14" }],
    ["tool.set_leave_reminder", { stop_code: "09037", service: "14", days: ["mon"], from: "07:00", to: "07:30", walk_minutes: 5 }],
  ]) {
    const context = await linked();
    await context.tool(op, args);
    assert.equal(context.record().counters.reads?.n ?? 0, op === "tool.set_leave_reminder" ? 1 : 1, op);
  }
});

test("the stop catalogue refresh reads LTA through the shared budget and stops at the pause", async () => {
  const { fetchBusStops } = require("../src/aiStops");
  const store = memoryRef({}, { nullFirst: true });
  const clock = { at: NOW };
  const quiet = { info() {}, warn() {} };
  const gate = makeLtaGate({ store: () => store, now: () => clock.at, limit: 4, log: quiet });
  let pages = 0;
  const page = async () => {
    pages += 1;
    return { ok: true, status: 200, json: async () => ({ value: Array.from({ length: 500 }, (_, i) => ({ BusStopCode: String(10000 + i) })) }) };
  };
  await assert.rejects(fetchBusStops("key", gate.fetcher(page)), (error) => error.busy === true);
  assert.equal(pages, 4);
  clock.at += 60_000;
  const refused = makeLtaGate({ store: () => store, now: () => clock.at, limit: 40, log: quiet });
  await assert.rejects(fetchBusStops("key", refused.fetcher(async () => ({ ok: false, status: 403, json: async () => ({}) }))), /LTA 403/);
  await assert.rejects(gate.guard(async () => "bus"), (error) => error.busy === true);
});

test("the connector counts Pro lookups in its own bucket, apart from the Live Activity one", async () => {
  const { makeRcGate } = require("../src/rcGate");
  const data = memoryRef({}, { nullFirst: true });
  const clock = { at: NOW };
  const paid = makeRcGate({ store: () => data, salt: () => "s", now: () => clock.at });
  const connector = makeRcGate({ store: () => data, salt: () => "s", now: () => clock.at, prefix: "rcai" });
  for (let i = 0; i < 60; i += 1) assert.equal(await connector({ ip: "9.9.9.9", scope: `link-${i}` }), true);
  assert.equal(await connector({ ip: "9.9.9.9", scope: "link-x" }), false);
  assert.equal(await paid({ ip: "9.9.9.9", scope: "starter-1" }), true);
  assert.ok(Object.keys(data.data).some((key) => key.startsWith("rcai:ip:")));
  assert.ok(Object.keys(data.data).some((key) => key.startsWith("rc:ip:")));
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/index.js"), "utf8");
  assert.match(source, /makeRcGate\(\{\s*prefix: "rcai"/);
});

const device = (n) => `device-${String(n).repeat(4)}-abcdefgh`;
const LINK_SET = [1, 2, 3, 4, 5].map((n) => ({ link: `link-${String(n).repeat(36)}`, secret: `secret-${String(n).repeat(40)}` }));
const putAs = (n, dev, extra = {}) => putBody({ link: LINK_SET[n].link, secret: LINK_SET[n].secret, device: dev, ...extra });

test("at the cap, links the same phone lost the reply for are discarded and the retry gets in", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) assert.equal((await context.call("PUT", putAs(n, device(7)))).statusCode, 204);
  const retry = await context.call("PUT", putAs(3, device(7)));
  assert.equal(retry.statusCode, 204);
  assert.deepEqual(Object.keys(context.data.owners.data.owner1), [LINK_SET[3].link]);
  assert.deepEqual(context.revokes.map((r) => r.link).sort(), [0, 1, 2].map((n) => LINK_SET[n].link).sort());
  for (let n = 0; n < 3; n += 1) assert.equal(context.data.links.data[LINK_SET[n].link], undefined);
});

test("at the cap, links with no assistants that are over an hour old are discarded", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) await context.call("PUT", putAs(n, device(n + 1)));
  assert.equal((await context.call("PUT", putAs(3, device(9)))).statusCode, 422);
  context.clock.at += 61 * 60_000;
  for (const n of [0, 1, 2]) context.data.links.data[LINK_SET[n].link].keepAt = context.clock.at;
  assert.equal((await context.call("PUT", putAs(3, device(9)))).statusCode, 204);
  assert.deepEqual(Object.keys(context.data.owners.data.owner1), [LINK_SET[3].link]);
});

test("at the cap, links that have an assistant, and young empty ones from another phone, stay", async () => {
  const context = setup();
  for (let n = 0; n < 3; n += 1) await context.call("PUT", putAs(n, device(n + 1)));
  await context.internal({ op: "grant.created", link: LINK_SET[0].link, grant: GRANT, client: "Claude" });
  context.clock.at += 61 * 60_000;
  for (const n of [0, 1, 2]) context.data.links.data[LINK_SET[n].link].keepAt = context.clock.at;
  assert.equal((await context.call("PUT", putAs(3, device(9)))).statusCode, 204);
  assert.deepEqual(Object.keys(context.data.owners.data.owner1).sort(), [LINK_SET[0].link, LINK_SET[3].link].sort());
  const young = setup();
  for (let n = 0; n < 3; n += 1) await young.call("PUT", putAs(n, device(n + 1)));
  young.clock.at += 30 * 60_000;
  assert.equal((await young.call("PUT", putAs(3, device(9)))).statusCode, 422);
  assert.equal(young.revokes.length, 0);
});

test("four links claimed at the same moment leave exactly three", async () => {
  const context = setup();
  const answers = await Promise.all([0, 1, 2, 3].map((n) => context.call("PUT", putAs(n, device(n + 1)))));
  assert.deepEqual(answers.map((r) => r.statusCode).sort(), [204, 204, 204, 422]);
  assert.equal(Object.keys(context.data.owners.data.owner1).length, 3);
  assert.equal(Object.keys(context.data.links.data).length, 3);
});
