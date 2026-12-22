const assert = require("node:assert/strict");
const { memoryRef } = require("./memory-ref");
const { catalogue } = require("./catalogue");
const { makeAILinkHandler, signature } = require("../../src/aiLink");
const { makeLtaGate } = require("../../src/aiLimit");

const NOW = Date.parse("2026-12-22T09:00:00+08:00");
const LINK = `link-${"a".repeat(36)}`;
const SECRET = `secret-${"x".repeat(40)}`;
const AI = `ai-link-secret-${"k".repeat(30)}`;
const STARTER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TOKEN = "ab".repeat(40);
const PUSH_TOKEN = "cd".repeat(40);
const DEVICE = "device-0001-abcdefgh";
const GRANT = "grant-0001-abcdef";
const HOUR = 3_600_000;

const favourites = {
  folders: [
    { name: "Home", stops: [{ code: "09037", name: "Orchard Stn", road: "Orchard Blvd", services: ["14", "174"], walk: 5 }] },
  ],
};

const putBody = (extra = {}) => ({ link: LINK, secret: SECRET, alertToken: TOKEN, environment: "production", transaction: "pro", starter: STARTER, device: DEVICE, allow: { alerts: true, live: true }, caps: ["trip"], favourites, ...extra });

function fakeResponse() {
  const response = { statusCode: 200, payload: undefined };
  response.status = (code) => { response.statusCode = code; return response; };
  response.json = (value) => { response.payload = JSON.parse(JSON.stringify(value)); return response; };
  response.send = (value) => { response.payload = value; return response; };
  response.end = () => response;
  return response;
}

const alertsBody = {
  value: {
    Status: 2,
    AffectedSegments: [{ Line: "NEL", Direction: "Punggol", Stations: "NE1,NE3,NE4,NE5,NE6", FreePublicBus: "NE1,NE3" }],
  },
};

const forecastBody = (day) => JSON.stringify({
  value: [{
    Date: day,
    Stations: [{
      Station: "NS24",
      Interval: [
        { Start: `${day}T08:30:00+08:00`, CrowdLevel: "m" },
        { Start: `${day}T09:00:00+08:00`, CrowdLevel: "h" },
        { Start: `${day}T09:30:00+08:00`, CrowdLevel: "l" },
        { Start: "2026-12-23T09:00:00+08:00", CrowdLevel: "h" },
      ],
    }],
  }],
});

const hoursTable = { "09037": { 14: [330, 1425, 340, 1420, 350, 1410], 174: [360, 30, -1, -1, 400, 1380] } };

function setup({ owner = "owner1", limit = 40, cap = true, hours = hoursTable } = {}) {
  const first = { nullFirst: true };
  const data = { links: memoryRef({}, first), pairings: memoryRef({}, first), starters: memoryRef({}, first), rules: memoryRef({}, first), owners: memoryRef({}, first), crowd: memoryRef({}, first) };
  const clock = { at: NOW };
  const pushes = [];
  const revokes = [];
  const fetches = [];
  const state = { alerts: null, stopLoads: 0, status: null, revokeFails: false, lta: "ok", push: { status: 200, reason: null }, train: "ok", trainReads: 0 };
  const bus = (seconds) => ({ EstimatedArrival: new Date(clock.at + seconds * 1000).toISOString(), Load: "SEA", Type: "DD" });
  const lta = makeLtaGate({ store: () => data.pairings, now: () => clock.at, limit, log: { info() {}, warn() {} } });
  const handler = makeAILinkHandler({
    links: () => data.links,
    pairings: () => data.pairings,
    starters: () => data.starters,
    ruleIndex: () => data.rules,
    owners: cap ? () => data.owners : null,
    lta,
    hours: () => hours,
    crowdForecasts: () => data.crowd,
    fetchTrainAlerts: async () => {
      state.trainReads += 1;
      if (state.train === "down") throw new Error("LTA 500 for TrainServiceAlerts");
      if (state.train === "refused") throw new Error("LTA 403 for TrainServiceAlerts");
      return state.alerts ?? alertsBody;
    },
    proOwner: async (transaction) => (transaction === "pro" ? owner : null),
    proStatus: async (transaction, customer, extra) => (state.status ? state.status(transaction, customer, extra) : { owner: transaction === "pro" ? owner : null, expires: null }),
    stops: async () => {
      state.stopLoads += 1;
      return catalogue();
    },
    fetchStop: async (code) => {
      fetches.push(code);
      if (state.lta === "down") throw new Error(`LTA 503 for ${code}`);
      if (state.lta === "refused") throw new Error(`LTA 403 for ${code}`);
      return [{ ServiceNo: "14", NextBus: bus(200), NextBus2: bus(500) }, { ServiceNo: "174", NextBus: bus(70) }];
    },
    makeAPNs: () => ({ send: async (message) => { pushes.push(message); return state.push; }, close() {} }),
    revoke: async (body) => {
      revokes.push(body);
      if (state.revokeFails) throw new Error("down");
    },
    secret: () => AI,
    reminders: () => true,
    now: () => clock.at,
    log: { info() {}, warn() {}, error() {} },
    ids: (() => { let n = 0; return () => `rule${++n}`; })(),
  });
  const call = async (method, body, extra = {}) => {
    const response = fakeResponse();
    await handler({ method, body, headers: {}, ...extra }, response);
    return response;
  };
  const internal = async (body, { at = clock.at } = {}) => {
    const raw = Buffer.from(JSON.stringify(body));
    const response = fakeResponse();
    await handler({ method: "POST", rawBody: raw, headers: { "x-ai-signature": signature(AI, raw, at) } }, response);
    return response;
  };
  const tool = async (op, body = {}) => (await internal({ op, link: LINK, grant: GRANT, ...body })).payload;
  const record = () => data.links.data[LINK];
  return { data, clock, pushes, revokes, fetches, state, handler, call, internal, tool, record, lta };
}

async function linked(options) {
  const context = setup(options);
  assert.equal((await context.call("PUT", putBody())).statusCode, 204);
  await context.data.starters.child(STARTER).set({ token: PUSH_TOKEN, environment: "production", owner: options?.owner ?? "owner1", updatedAt: NOW, lastStartAt: null });
  assert.deepEqual((await context.internal({ op: "grant.created", link: LINK, grant: GRANT, client: "Claude" })).payload, { ok: true });
  await context.data.crowd.child("NSL").set({ day: "2026-12-22", body: forecastBody("2026-12-22"), fetchedAt: NOW });
  return context;
}

module.exports = { NOW, LINK, SECRET, AI, STARTER, TOKEN, DEVICE, GRANT, HOUR, putBody, favourites, fakeResponse, setup, linked, alertsBody, forecastBody, hoursTable };
