const ALERT_TOKEN = /^[0-9a-f]{64,160}$/;
const MAX_STOP_NAME = 80;
const MAX_ALERT_LIMIT = 3;

function alertFields(body) {
  const { alertToken, stopName, alertLimit } = body ?? {};
  const hasToken = alertToken !== undefined && alertToken !== null;
  if (hasToken && !(typeof alertToken === "string" && ALERT_TOKEN.test(alertToken))) return null;

  let name = null;
  if (stopName !== undefined && stopName !== null) {
    if (typeof stopName !== "string") return null;
    const trimmed = stopName.trim();
    if (trimmed.length > MAX_STOP_NAME) return null;
    name = trimmed || null;
  }

  let limit = null;
  if (alertLimit !== undefined && alertLimit !== null) {
    if (!Number.isInteger(alertLimit) || alertLimit < 1 || alertLimit > MAX_ALERT_LIMIT) return null;
    limit = hasToken ? alertLimit : null;
  }

  return { alertToken: hasToken ? alertToken : null, stopName: name, alertLimit: limit };
}

module.exports = { alertFields, ALERT_TOKEN, MAX_STOP_NAME, MAX_ALERT_LIMIT };
