const net = require("node:net");

function clientIp(request) {
  const forwarded = String(request?.headers?.["x-forwarded-for"] ?? "");
  const last = forwarded.split(",").map((part) => part.trim()).filter(Boolean).at(-1);
  if (last && net.isIP(last)) return last;
  const direct = request?.ip;
  return typeof direct === "string" && net.isIP(direct) ? direct : "unknown";
}

module.exports = { clientIp };
