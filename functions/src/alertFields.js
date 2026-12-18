const { parseRouteStops, parseStopRoutes } = require("./stopsAway");

const ALERT_TOKEN = /^[0-9a-f]{64,200}$/;
const MAX_STOP_NAME = 80;
const MAX_ALERT_LIMIT = 3;
const MAX_ALERT_LEAD = 20;
const MAX_ALERT_LEADS = 3;
const MAX_ALERT_WALK = 30;
const MAX_ALERT_STOP_LEAD = 5;
const MAX_STOP_ALERT_WINDOW = 15;

const UNSAFE_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

function cleanStopName(stopName) {
  return typeof stopName === "string" ? Array.from(stopName.replace(UNSAFE_CHARS, " ").trim()).slice(0, MAX_STOP_NAME).join("").trim() || null : null;
}

function alertFields(body) {
  const { alertToken, stopName, alertLimit, alertSoon, alertLeads, alertStopLeads, alertNext, alertLeave, alertWalk, alertStops, routeStops, visit, caps } = body ?? {};
  const token = typeof alertToken === "string" && ALERT_TOKEN.test(alertToken) ? alertToken : null;
  const name = cleanStopName(stopName);
  const limit = token && Number.isInteger(alertLimit) && alertLimit >= 1 && alertLimit <= MAX_ALERT_LIMIT ? alertLimit : null;
  const picked = token && Array.isArray(alertLeads) ? [...new Set(alertLeads.filter((lead) => Number.isInteger(lead) && lead >= 0 && lead <= MAX_ALERT_LEAD))].sort((a, b) => b - a).slice(0, MAX_ALERT_LEADS) : [];
  const stopLeads = token && Array.isArray(alertStopLeads)
    ? [...new Set(alertStopLeads.filter((lead) => Number.isInteger(lead) && lead >= 1 && lead <= MAX_ALERT_STOP_LEAD))].sort((a, b) => b - a).slice(0, Math.max(0, MAX_ALERT_LEADS - picked.length))
    : [];
  const walk = token && Number.isInteger(alertWalk) && alertWalk >= 1 && alertWalk <= MAX_ALERT_WALK ? alertWalk : null;
  const leave = walk && Number.isInteger(alertLeave) && alertLeave >= 1 && alertLeave <= MAX_ALERT_LEAD && picked.includes(alertLeave) ? alertLeave : null;
  const stops = parseRouteStops(routeStops);
  return {
    alertToken: token,
    stopName: name,
    alertLimit: limit,
    alertSoon: token && alertSoon === true ? true : null,
    alertLeads: picked.length ? picked : null,
    alertStopLeads: stopLeads.length ? stopLeads : null,
    alertNext: token && alertNext === true ? true : null,
    alertLeave: leave,
    alertWalk: leave ? walk : null,
    alertStops: token && alertStops === true ? true : null,
    routeStops: stops,
    visit: visit === 1 || visit === 2 ? visit : null,
    liveStops: Array.isArray(caps) && caps.includes("stopsAway") ? true : null,
  };
}

function stopAlertFields(body) {
  const { alertToken, stopName, alertWindow, routeStopsByService, caps } = body ?? {};
  const token = typeof alertToken === "string" && ALERT_TOKEN.test(alertToken) ? alertToken : null;
  const name = cleanStopName(stopName);
  const window = token && Number.isInteger(alertWindow) && alertWindow >= 1 && alertWindow <= MAX_STOP_ALERT_WINDOW ? alertWindow : null;
  const routes = token && window ? parseStopRoutes(routeStopsByService) : null;
  return {
    alertToken: window ? token : null,
    stopName: name,
    alertWindow: window,
    routeStopsByService: routes,
    alertKeys: Array.isArray(caps) && caps.includes("stopAlertKeys") ? true : null,
  };
}

module.exports = { alertFields, stopAlertFields, ALERT_TOKEN, MAX_STOP_NAME, MAX_ALERT_LIMIT, MAX_STOP_ALERT_WINDOW };
