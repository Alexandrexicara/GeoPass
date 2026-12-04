function distanceInMeters(lat1, lon1, lat2, lon2) {
  const earthRadius = 6371000;
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) ** 2;

  return 2 * earthRadius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function evaluateLocationEvent({
  latitude,
  longitude,
  accuracyMeters,
  source,
  station,
  balanceCents
}) {
  const distanceMeters = distanceInMeters(
    Number(station.latitude),
    Number(station.longitude),
    latitude,
    longitude
  );

  const radiusMeters = Number(station.radius_meters);
  const accuracy = Number.isFinite(accuracyMeters) ? accuracyMeters : null;

  if (accuracy !== null && accuracy > 50) {
    return { status: "RED", reason: "LOCATION_ACCURACY_TOO_LOW", distanceMeters };
  }

  if (distanceMeters > radiusMeters) {
    return { status: "RED", reason: "OUTSIDE_STATION_ZONE", distanceMeters };
  }

  if (Number(balanceCents) <= 0) {
    return { status: "RED", reason: "INSUFFICIENT_BALANCE", distanceMeters };
  }

  return {
    status: "GREEN",
    reason: source === "uwb" ? "UWB_DEVICE_IN_ZONE_WITH_CREDIT" : "DEVICE_IN_GEOFENCE_WITH_CREDIT",
    distanceMeters
  };
}

module.exports = { distanceInMeters, evaluateLocationEvent };
