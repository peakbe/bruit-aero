// ===============================================================
// aviation.js — Helpers partagés (choix de piste, décodage METAR)
// Une seule règle de choix de piste pour toute l'application.
// ===============================================================

import { RUNWAY_HEADINGS } from "./config.js";

/** Écart absolu (0–180°) entre deux caps. */
export function angleDiff(a, b) {
  return Math.abs(((a - b + 540) % 360) - 180);
}

/**
 * Piste en service : celle qui offre le plus de vent de face
 * (équivaut à choisir la piste dont le cap est le plus proche du vent).
 * ex. EBLG : vent 160° -> "22" (et non "04" comme avec un simple seuil à 180°).
 */
export function pickRunway(airport, windDeg) {
  const runways = RUNWAY_HEADINGS[airport];
  if (!runways) return null;

  let best = null;
  let bestHeadwind = -Infinity;

  for (const [num, heading] of Object.entries(runways)) {
    const headwind = Math.cos((angleDiff(windDeg, heading) * Math.PI) / 180);
    if (headwind > bestHeadwind) {
      bestHeadwind = headwind;
      best = num;
    }
  }
  return best;
}

/** Vent METAR : 19006KT, 19006G18KT, VRB03KT. */
export function parseMetarWind(raw) {
  if (!raw) return null;
  const m = raw.match(/\b(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?KT\b/);
  if (!m) return null;
  return {
    dirDeg: m[1] === "VRB" ? null : parseInt(m[1], 10),
    speedKt: parseInt(m[2], 10),
    gustKt: m[3] ? parseInt(m[3], 10) : null
  };
}

/** QNH METAR (Q1013) en hPa. */
export function parseMetarQnh(raw) {
  const m = raw ? raw.match(/\bQ(\d{4})\b/) : null;
  return m ? parseInt(m[1], 10) : null;
}

/** Température METAR (17/07, M02/M04) en °C. */
export function parseMetarTemp(raw) {
  const m = raw ? raw.match(/\s(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/) : null;
  return m ? parseInt(m[1].replace("M", "-"), 10) : null;
}

/** Tendance METAR : NOSIG / BECMG / TEMPO (ou chaîne vide). */
export function parseMetarTrend(raw) {
  const m = raw ? raw.match(/\b(NOSIG|BECMG|TEMPO)\b/) : null;
  return m ? m[1] : "";
}
