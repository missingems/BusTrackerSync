const LTA_URL = "https://datamall2.mytransport.sg/ltaodataservice/PCDForecast";
const LINES = ["NSL", "EWL", "CGL", "NEL", "CCL", "CEL", "DTL", "TEL", "BPL", "SLRT", "PLRT"];
const SGT_OFFSET = 8 * 3600 * 1000;
const RETRY_MS = 14 * 60 * 1000;

function sgDay(time) {
  return new Date(time + SGT_OFFSET).toISOString().slice(0, 10);
}

function coversDay(parsed, day) {
  for (const entry of parsed?.value ?? []) {
    for (const station of entry?.Stations ?? []) {
      for (const slot of station?.Interval ?? []) {
        const start = Date.parse(slot?.Start ?? "");
        const level = String(slot?.CrowdLevel ?? "").trim().toLowerCase();
        if (Number.isFinite(start) && sgDay(start) === day && ["l", "m", "h"].includes(level)) return true;
      }
    }
  }
  return false;
}

async function fetchForecast(line, accountKey, fetchImpl = fetch) {
  const response = await fetchImpl(`${LTA_URL}?TrainLine=${line}`, {
    headers: { AccountKey: accountKey, accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`LTA ${response.status} for PCDForecast ${line}`);
  return response.text();
}

async function refreshForecasts({ ref, fetchBody, now = Date.now, lines = LINES }) {
  const today = sgDay(now());
  const result = { fresh: [], held: [], failed: [], waiting: [] };
  for (const line of lines) {
    const entry = (await ref.child(line).get()).val();
    if (entry?.day === today) {
      result.held.push(line);
      continue;
    }
    if (entry?.attemptedAt && now() - entry.attemptedAt < RETRY_MS) {
      result.waiting.push(line);
      continue;
    }
    try {
      const body = await fetchBody(line);
      if (!coversDay(JSON.parse(body), today)) throw new Error(`PCDForecast ${line} has no slots for ${today}`);
      await ref.child(line).set({ day: today, body, fetchedAt: now() });
      result.fresh.push(line);
    } catch (error) {
      await ref.child(line).update({ attemptedAt: now(), error: String(error.message).slice(0, 200) });
      result.failed.push(line);
    }
  }
  return result;
}

function makeForecastHandler({ ref, now = Date.now }) {
  return async (request, response) => {
    if (request.method !== "GET") {
      response.status(405).json({ error: "method" });
      return;
    }
    const line = String(request.query.line ?? "").toUpperCase();
    if (!LINES.includes(line)) {
      response.status(400).json({ error: "line" });
      return;
    }
    const entry = (await ref.child(line).get()).val();
    if (!entry?.body || entry.day !== sgDay(now())) {
      response.set("Cache-Control", "public, max-age=60");
      response.status(404).json({ error: "unavailable" });
      return;
    }
    response.set("Cache-Control", "public, max-age=900");
    response.set("Content-Type", "application/json; charset=utf-8");
    response.status(200).send(entry.body);
  };
}

module.exports = { LINES, sgDay, coversDay, fetchForecast, refreshForecasts, makeForecastHandler };
