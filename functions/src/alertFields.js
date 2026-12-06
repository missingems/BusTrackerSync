const ALERT_TOKEN = /^[0-9a-f]{64,200}$/;
const MAX_STOP_NAME = 80;
const MAX_ALERT_LIMIT = 3;
const ALERT_LEADS = [0, 2, 3, 4, 5, 8, 10];
const MAX_ALERT_LEADS = 4;

function alertFields(body) {
  const { alertToken, stopName, alertLimit, alertSoon, alertLeads } = body ?? {};
  const token = typeof alertToken === "string" && ALERT_TOKEN.test(alertToken) ? alertToken : null;
  const name = typeof stopName === "string" ? Array.from(stopName.trim()).slice(0, MAX_STOP_NAME).join("").trim() || null : null;
  const limit = token && Number.isInteger(alertLimit) && alertLimit >= 1 && alertLimit <= MAX_ALERT_LIMIT ? alertLimit : null;
  const picked = token && Array.isArray(alertLeads) ? [...new Set(alertLeads.filter((lead) => ALERT_LEADS.includes(lead)))].sort((a, b) => b - a).slice(0, MAX_ALERT_LEADS) : [];
  return { alertToken: token, stopName: name, alertLimit: limit, alertSoon: token && alertSoon === true ? true : null, alertLeads: picked.length ? picked : null };
}

module.exports = { alertFields, ALERT_TOKEN, MAX_STOP_NAME, MAX_ALERT_LIMIT };
