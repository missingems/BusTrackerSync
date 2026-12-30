const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { build } = require("./support/connectorFixture");
const { LEVEL_NAMES, FREE_BUS } = require("../src/aiTools");

const FILE = path.join(__dirname, "fixtures", "connector-output.json");

test("the connector fixture is what the server really answers (regenerate with node test/support/writeFixture.js)", async () => {
  const built = await build();
  if (process.env.WRITE_FIXTURE === "1") fs.writeFileSync(FILE, `${JSON.stringify(built, null, 2)}\n`);
  assert.deepEqual(JSON.parse(fs.readFileSync(FILE, "utf8")), built);
});

test("the fixture covers every crowd level, every free bus value and every error the tools can answer", async () => {
  const built = await build();
  const levels = new Set(built["tool.get_train_crowd"].flatMap((r) => (r.stations ?? []).flatMap((s) => s.slots.map((x) => x.level))));
  assert.deepEqual([...levels].sort(), [...LEVEL_NAMES].sort());
  const free = new Set(built["tool.get_train_status"].flatMap((r) => (r.lines ?? []).map((l) => l.free_bus)));
  assert.deepEqual([...free].sort(), [...FREE_BUS].sort());
  const errors = new Set(Object.values(built).flat().map((r) => r.error).filter(Boolean));
  for (const code of ["unlinked", "pro_ended", "rate_limited", "busy", "unavailable", "invalid", "unknown_stop", "unknown_service", "unknown_station", "hours_unknown"]) assert.ok(errors.has(code), code);
  const reasons = new Set(Object.values(built).flat().map((r) => r.reason).filter(Boolean));
  for (const code of ["alerts_off", "app_update", "rate_limited", "unavailable"]) assert.ok(reasons.has(code), code);
  const hours = built["tool.get_service_hours"].flatMap((r) => r.services ?? []);
  assert.ok(hours.some((row) => row.weekday?.last_next_day === true));
  assert.ok(hours.some((row) => row.weekday === null && row.sunday === null));
});
