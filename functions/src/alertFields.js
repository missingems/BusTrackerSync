const ALERT_TOKEN = /^[0-9a-f]{64,200}$/;
const MAX_STOP_NAME = 80;
const MAX_ALERT_LIMIT = 3;
const MAX_ALERT_LEAD = 20;
const MAX_ALERT_LEADS = 3;
const MAX_ALERT_WALK = 30;

function alertFields(body) {
  const { alertToken, stopName, alertLimit, alertSoon, alertLeads, alertNext, alertLeave, alertWalk } = body ?? {};
  const token = typeof alertToken === "string" && ALERT_TOKEN.test(alertToken) ? alertToken : null;
  const name = typeof stopName === "string" ? Array.from(stopName.trim()).slice(0, MAX_STOP_NAME).join("").trim() || null : null;
  const limit = token && Number.isInteger(alertLimit) && alertLimit >= 1 && alertLimit <= MAX_ALERT_LIMIT ? alertLimit : null;
  const picked = token && Array.isArray(alertLeads) ? [...new Set(alertLeads.filter((lead) => Number.isInteger(lead) && lead >= 0 && lead <= MAX_ALERT_LEAD))].sort((a, b) => b - a).slice(0, MAX_ALERT_LEADS) : [];
  const walk = token && Number.isInteger(alertWalk) && alertWalk >= 1 && alertWalk <= MAX_ALERT_WALK ? alertWalk : null;
  const leave = walk && Number.isInteger(alertLeave) && alertLeave >= 1 && alertLeave <= MAX_ALERT_LEAD && picked.includes(alertLeave) ? alertLeave : null;
  return { alertToken: token, stopName: name, alertLimit: limit, alertSoon: token && alertSoon === true ? true : null, alertLeads: picked.length ? picked : null, alertNext: token && alertNext === true ? true : null, alertLeave: leave, alertWalk: leave ? walk : null };
}

module.exports = { alertFields, ALERT_TOKEN, MAX_STOP_NAME, MAX_ALERT_LIMIT };
