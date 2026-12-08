// ===============================================================
// plane-icon.js — Icône d'avion (remplace les points bleus du radar)
// ===============================================================

export const PLANE_COLOR = "#38bdf8";     // même bleu que les anciens points
export const PLANE_COLOR_HL = "#00ffff";  // surbrillance (avion cliqué)
export const PLANE_SIZE = 24;             // taille de l'icône en pixels

// Silhouette d'avion pointant vers le nord (viewBox 24 x 24)
const PLANE_PATH =
  "M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z";

/** Cap de l'icône : trajectoire sol (track) d'abord, sinon cap, sinon 0 (nord). */
export function planeHeading(p) {
  const raw = p?.track ?? p?.heading ?? p?.true_heading ?? p?.mag_heading ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) ? ((n % 360) + 360) % 360 : 0;
}

export function planeIcon(heading = 0) {
  return L.divIcon({
    className: "plane-icon", // remplace "leaflet-div-icon" : pas de fond blanc ni de bordure
    html:
      `<div class="plane-glyph" style="width:${PLANE_SIZE}px;height:${PLANE_SIZE}px;` +
      `color:${PLANE_COLOR};transform:rotate(${heading}deg);` +
      `will-change:transform;cursor:pointer">` +
      `<svg viewBox="0 0 24 24" width="${PLANE_SIZE}" height="${PLANE_SIZE}" fill="currentColor" ` +
      `stroke="#0c4a6e" stroke-width="0.5" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">` +
      `<path d="${PLANE_PATH}"/></svg></div>`,
    iconSize: [PLANE_SIZE, PLANE_SIZE],
    iconAnchor: [PLANE_SIZE / 2, PLANE_SIZE / 2] // centre de l'icône = position de l'avion
  });
}

function glyphOf(marker) {
  const el = marker && typeof marker.getElement === "function" ? marker.getElement() : null;
  return el ? el.querySelector(".plane-glyph") : null;
}

/** Met à jour l'orientation sans recréer l'icône (pas de scintillement). */
export function setPlaneHeading(marker, heading) {
  const g = glyphOf(marker);
  if (g) g.style.transform = `rotate(${heading}deg)`;
}

/** Surbrillance : couleur cyan + halo (l'ancien code épaississait le contour). */
export function setPlaneHighlight(marker, on) {
  const g = glyphOf(marker);
  if (!g) return;
  g.style.color = on ? PLANE_COLOR_HL : PLANE_COLOR;
  g.style.filter = on ? `drop-shadow(0 0 4px ${PLANE_COLOR_HL})` : "";
}
