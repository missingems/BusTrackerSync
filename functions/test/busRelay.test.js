const test = require("node:test");
const assert = require("node:assert/strict");
const { makeRelayHandler, makeRelayedFetch } = require("../src/busRelay");

const good = JSON.stringify({ Services: [{ ServiceNo: "1" }] });
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
const relayed = (options) => {
  const calls = { relay: 0, direct: 0 };
  const route = makeRelayedFetch({
    url: "https://relay.test/busRelay",
    direct: async (stop, key, timeout) => { calls.direct += 1; calls.timeout = timeout; return [{ ServiceNo: "direct" }]; },
    ...options,
    fetchImpl: async (...args) => { calls.relay += 1; return options.fetchImpl(...args); },
  });
  return { ...route, calls };
};

test("a good answer comes through the fixed address only", async () => {
  const { fetcher, stats, calls } = relayed({ fetchImpl: async () => reply(200, { status: 200, text: good }) });
  assert.deepEqual(await fetcher("09048", "k"), [{ ServiceNo: "1" }]);
  assert.deepEqual([calls.relay, calls.direct, stats.relay], [1, 0, 1]);
});

test("a helper that is down falls back to today's route", async () => {
  for (const fetchImpl of [
    async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); },
    async () => reply(500, {}),
    async () => reply(401, {}),
    async () => reply(502, { error: "TimeoutError" }),
    async () => reply(200, { odd: true }),
    async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("html"); } }),
  ]) {
    const { fetcher, stats, calls } = relayed({ fetchImpl });
    assert.deepEqual(await fetcher("09048", "k"), [{ ServiceNo: "direct" }]);
    assert.deepEqual([calls.direct, calls.timeout, stats.direct, stats.relayErrors], [1, 5000, 1, 1]);
    assert.ok(stats.reason);
  }
});

test("a slow helper is given up on in time", async () => {
  const { fetcher, stats } = relayed({
    fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
      const hold = setTimeout(resolve, 9000);
      signal.addEventListener("abort", () => { clearTimeout(hold); reject(signal.reason); });
    }),
  });
  const started = Date.now();
  assert.deepEqual(await fetcher("09048", "k"), [{ ServiceNo: "direct" }]);
  assert.ok(Date.now() - started < 3200);
  assert.equal(stats.reason, "TimeoutError");
});

test("after two helper failures the rest of the run goes direct", async () => {
  const { fetcher, calls } = relayed({ fetchImpl: async () => reply(500, {}) });
  for (let index = 0; index < 5; index += 1) await fetcher("09048", "k");
  assert.deepEqual([calls.relay, calls.direct], [2, 5]);
});

test("a refusal of the fixed address is not dodged", async () => {
  const { fetcher, stats, calls } = relayed({ fetchImpl: async () => reply(200, { status: 403, text: "Access Denied" }) });
  await assert.rejects(fetcher("09048", "k"), /LTA 403 for 09048/);
  assert.deepEqual([calls.direct, stats.refused], [0, 1]);
});

test("the off switch and an empty address use today's route, a broken switch does not", async () => {
  const fetchImpl = async () => reply(200, { status: 200, text: good });
  const off = relayed({ fetchImpl, isOff: async () => true });
  await off.fetcher("09048", "k");
  assert.deepEqual([off.calls.relay, off.calls.direct], [0, 1]);
  const none = relayed({ fetchImpl, url: "" });
  await none.fetcher("09048", "k");
  assert.deepEqual([none.calls.relay, none.calls.direct], [0, 1]);
  const broken = relayed({ fetchImpl, isOff: async () => { throw new Error("db"); } });
  await broken.fetcher("09048", "k");
  assert.deepEqual([broken.calls.relay, broken.calls.direct], [1, 0]);
});

test("the helper answers only our key, GET and real stop codes", async () => {
  const asked = [];
  const handler = makeRelayHandler({ accountKey: () => "right", fetchImpl: async (url) => { asked.push(url); return { status: 403, text: async () => "Access Denied" }; } });
  const ask = async (method, key, stop) => {
    const out = {};
    const response = { set() {}, status(code) { out.status = code; return this; }, json(body) { out.body = body; } };
    await handler({ method, query: { stop }, get: (name) => (name === "X-Relay-Key" ? key : undefined) }, response);
    return out;
  };
  assert.equal((await ask("POST", "right", "09048")).status, 405);
  assert.equal((await ask("GET", "wrong", "09048")).status, 401);
  assert.equal((await ask("GET", undefined, "09048")).status, 401);
  assert.equal((await ask("GET", "right", "9048&x=1")).status, 400);
  assert.equal(asked.length, 0);
  assert.deepEqual(await ask("GET", "right", "09048"), { status: 200, body: { status: 403, text: "Access Denied" } });
  assert.match(asked[0], /BusStopCode=09048$/);
});

test("the helper reports when LTA does not answer", async () => {
  const handler = makeRelayHandler({ accountKey: () => "right", fetchImpl: async () => { throw new TypeError("x"); } });
  const out = {};
  await handler({ method: "GET", query: { stop: "09048" }, get: () => "right" }, { set() {}, status(code) { out.status = code; return this; }, json() {} });
  assert.equal(out.status, 502);
});
