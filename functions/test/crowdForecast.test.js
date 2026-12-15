const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryRef } = require("./support/memory-ref");
const { sgDay, coversDay, refreshForecasts, makeForecastHandler } = require("../src/crowdForecast");

const NOON_SGT = Date.parse("2026-12-05T12:00:00+08:00");
const body = (start, level = "l") => JSON.stringify({
  value: [{ Date: start, Stations: [{ Station: "NS17", Interval: [{ Start: start, CrowdLevel: level }] }] }],
});
const today = body("2026-12-05T06:00:00+08:00");

function fakeResponse() {
  const response = { statusCode: 0, headers: {}, payload: undefined };
  response.set = (key, value) => { response.headers[key] = value; return response; };
  response.status = (code) => { response.statusCode = code; return response; };
  response.json = (value) => { response.payload = value; return response; };
  response.send = (value) => { response.payload = value; return response; };
  return response;
}

test("sgDay uses Singapore time", () => {
  assert.equal(sgDay(Date.parse("2026-12-05T17:30:00Z")), "2026-12-06");
  assert.equal(sgDay(Date.parse("2026-12-05T15:59:00Z")), "2026-12-05");
});

test("coversDay needs a known level on that day", () => {
  assert.equal(coversDay(JSON.parse(today), "2026-12-05"), true);
  assert.equal(coversDay(JSON.parse(body("2026-12-04T06:00:00+08:00")), "2026-12-05"), false);
  assert.equal(coversDay(JSON.parse(body("2026-12-05T06:00:00+08:00", "NA")), "2026-12-05"), false);
  assert.equal(coversDay({}, "2026-12-05"), false);
});

test("refresh stores today's forecast and holds it", async () => {
  const ref = memoryRef({});
  let calls = 0;
  const fetchBody = async () => { calls += 1; return today; };
  const first = await refreshForecasts({ ref, fetchBody, now: () => NOON_SGT, lines: ["NSL"] });
  assert.deepEqual(first.fresh, ["NSL"]);
  assert.equal(ref.data.NSL.day, "2026-12-05");
  const second = await refreshForecasts({ ref, fetchBody, now: () => NOON_SGT + 60_000, lines: ["NSL"] });
  assert.deepEqual(second.held, ["NSL"]);
  assert.equal(calls, 1);
});

test("a failure keeps yesterday's body and waits before retrying", async () => {
  const ref = memoryRef({ NSL: { day: "2026-12-04", body: "old", fetchedAt: 1 } });
  const failing = async () => { throw new Error("LTA 500 for PCDForecast NSL"); };
  const first = await refreshForecasts({ ref, fetchBody: failing, now: () => NOON_SGT, lines: ["NSL"] });
  assert.deepEqual(first.failed, ["NSL"]);
  assert.equal(ref.data.NSL.body, "old");
  const soon = await refreshForecasts({ ref, fetchBody: failing, now: () => NOON_SGT + 5 * 60_000, lines: ["NSL"] });
  assert.deepEqual(soon.waiting, ["NSL"]);
  const later = await refreshForecasts({ ref, fetchBody: async () => today, now: () => NOON_SGT + 15 * 60_000, lines: ["NSL"] });
  assert.deepEqual(later.fresh, ["NSL"]);
  assert.equal(ref.data.NSL.error, undefined);
});

test("a body without today's slots is a failure", async () => {
  const ref = memoryRef({});
  const result = await refreshForecasts({ ref, fetchBody: async () => body("2026-12-04T06:00:00+08:00"), now: () => NOON_SGT, lines: ["NSL"] });
  assert.deepEqual(result.failed, ["NSL"]);
  assert.equal(ref.data.NSL.body, undefined);
});

test("handler serves only today's forecast", async () => {
  const ref = memoryRef({ NSL: { day: "2026-12-05", body: today, fetchedAt: 1 }, EWL: { day: "2026-12-04", body: "old" } });
  const handler = makeForecastHandler({ ref, now: () => NOON_SGT });
  const ok = fakeResponse();
  await handler({ method: "GET", query: { line: "nsl" } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.payload, today);
  assert.match(ok.headers["Cache-Control"], /max-age=900/);
  const stale = fakeResponse();
  await handler({ method: "GET", query: { line: "EWL" } }, stale);
  assert.equal(stale.statusCode, 404);
  const bad = fakeResponse();
  await handler({ method: "GET", query: { line: "XYZ" } }, bad);
  assert.equal(bad.statusCode, 400);
  const post = fakeResponse();
  await handler({ method: "POST", query: { line: "NSL" } }, post);
  assert.equal(post.statusCode, 405);
});
