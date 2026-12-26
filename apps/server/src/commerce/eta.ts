import type { SupportedCity } from "../domain/constants.js";

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Deterministic fallback origins (mean lat/lng centroid of the 20 official
 * dataset restaurants in each city), used only when a caller supplies a city
 * name without coordinates (e.g., eval token users).
 */
export const CITY_DEFAULT_COORDS: Record<SupportedCity, Coordinates> = {
  Bengaluru: { lat: 12.96801, lng: 77.5871 },
  Chennai: { lat: 13.06893, lng: 80.27467 },
  Delhi: { lat: 28.62248, lng: 77.21457 },
  Hyderabad: { lat: 17.38923, lng: 78.48036 },
  Mumbai: { lat: 19.05897, lng: 72.87822 },
  Pune: { lat: 18.51159, lng: 73.87447 },
};

/** Assumed urban scooter delivery speed: 20 km/h => 3 minutes per km. */
export const DELIVERY_SPEED_KMH = 20;
export const DELIVERY_MINUTES_PER_KM = 60 / DELIVERY_SPEED_KMH; // 3

const EARTH_RADIUS_KM = 6371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Great-circle Haversine distance in kilometers. */
export function haversineDistanceKm(origin: Coordinates, destination: Coordinates): number {
  const lat1 = toRadians(origin.lat);
  const lat2 = toRadians(destination.lat);
  const dLat = toRadians(destination.lat - origin.lat);
  const dLng = toRadians(destination.lng - origin.lng);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/**
 * Travel minutes rounded UP (`Math.ceil`) to whole minutes so ETA never
 * under-promises delivery time.
 */
export function estimateTravelMinutes(distanceKm: number): number {
  if (distanceKm <= 0) return 0;
  return Math.ceil(distanceKm * DELIVERY_MINUTES_PER_KM);
}

export interface EtaBreakdown {
  distanceKm: number;
  travelMinutes: number;
  etaMinutes: number;
}

export function computeEta(
  origin: Coordinates,
  restaurant: Coordinates,
  prepMinutes: number,
): EtaBreakdown {
  const rawDistanceKm = haversineDistanceKm(origin, restaurant);
  const travelMinutes = estimateTravelMinutes(rawDistanceKm);
  return {
    distanceKm: Math.round(rawDistanceKm * 100) / 100,
    travelMinutes,
    etaMinutes: prepMinutes + travelMinutes,
  };
}
