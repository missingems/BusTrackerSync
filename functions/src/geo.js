function coordinate(latitude, longitude) {
  const lat = Number.parseFloat(latitude);
  const lng = Number.parseFloat(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  if (lat < 1 || lat > 1.6 || lng < 103.5 || lng > 104.2) return null;
  return { lat, lng };
}

module.exports = { coordinate };
