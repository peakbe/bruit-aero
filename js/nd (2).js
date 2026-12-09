// ===============================================================
// nd.js — ND Airbus PRO v8 (ND + Panel + FPV + METAR + WX Radar)
// ===============================================================

import { map, planeIndex } from "./map.js";
import { RUNWAY_HEADINGS } from "./config.js";
import { setPlaneHighlight } from "./plane-icon.js";
import {
  pickRunway,
  parseMetarWind,
  parseMetarQnh,
  parseMetarTrend
} from "./aviation.js";

const MS_TO_KT = 1.94384;
const MS_TO_KMH = 3.6;

// ===============================================================
// État ND
// ===============================================================
let selectedHex = null;
let fpvMarker = null;

// Météo par aéroport, alimentée par app.js (une seule source de vérité : le worker)
const ndWx = {
  EBLG: { raw: null, wx: null },
  EBCI: { raw: null, wx: null }
};

// ===============================================================
// FPV Airbus — Icône Cyan Style Cockpit
// ===============================================================
const fpvIcon = L.divIcon({
  className: "fpv-icon",
  html: `
    <svg width="42" height="42" viewBox="0 0 42 42">
      <circle cx="21" cy="21" r="9" stroke="#00ffff" stroke-width="2" fill="none"/>
      <line x1="10" y1="21" x2="32" y2="21" stroke="#00ffff" stroke-width="2"/>
      <line x1="15" y1="26" x2="21" y2="32" stroke="#00ffff" stroke-width="2"/>
      <line x1="27" y1="26" x2="21" y2="32" stroke="#00ffff" stroke-width="2"/>
    </svg>
  `,
  iconSize: [42, 42],
  iconAnchor: [21, 21]
});

// ===============================================================
// API Publique (FIDS & Radar Interaction)
// ===============================================================
export function setSelectedAircraft(hex) {
  selectedHex = hex;
}

export function centerOnAircraft(hex) {
  const plane = planeIndex[hex];
  if (!plane) return;

  const { lat, lon } = plane.options.data;
  map.setView([lat, lon], 11, { animate: true });
}

export function highlightAircraft(hex) {
  const plane = planeIndex[hex];
  if (!plane) return;

  setPlaneHighlight(plane, true);

  clearTimeout(plane._highlightTimer);
  plane._highlightTimer = setTimeout(() => {
    setPlaneHighlight(plane, false);
  }, 2500);
}

// ===============================================================
// FPV Airbus (Flight Path Vector)
// ===============================================================
function clearFPV() {
  if (fpvMarker) {
    map.removeLayer(fpvMarker);
    fpvMarker = null;
  }
}

export function updateFPV(hex) {
  const plane = planeIndex[hex];
  if (!plane) { clearFPV(); return; } // l'avion a disparu du radar : plus de FPV fantôme

  const p = plane.options.data;
  if (!p) return;

  // Track sol réel (TRK) servant d'orientation au vecteur FPV
  const hdg = p.heading || p.true_heading || p.mag_heading || p.track || 0;
  const trk = p.track ?? hdg;
  const fpvHeading = ((trk % 360) + 360) % 360;

  const { lat, lon } = p;

  if (!fpvMarker) {
    fpvMarker = L.marker([lat, lon], {
      icon: fpvIcon,
      rotationAngle: fpvHeading,
      rotationOrigin: "center center"
    }).addTo(map);
  } else {
    fpvMarker.setLatLng([lat, lon]);
    if (typeof fpvMarker.setRotationAngle === "function") {
      fpvMarker.setRotationAngle(fpvHeading);
    }
  }
}

// ===============================================================
// METEO (alimentée par app.js via le worker)
// ===============================================================
export function setNdMeteo(apt, data) {
  if (!ndWx[apt]) return;
  ndWx[apt] = { raw: data?.metar ?? null, wx: data?.meteo ?? null };
  refreshNdWeatherPanel();
}

/** Aéroport affiché dans le ND : le filtre courant, "ALL" => EBLG. */
function currentNdAirport() {
  return window.currentAirport === "EBCI" ? "EBCI" : "EBLG";
}

// ===============================================================
// Panneau ND — QNH / TREND / GUST / WX RADAR (indépendant de l'avion sélectionné)
// ===============================================================
export function refreshNdWeatherPanel() {
  const { raw, wx } = ndWx[currentNdAirport()];

  const elQnh   = document.getElementById("nd-qnh");
  const elTrend = document.getElementById("nd-trend");
  const elGust  = document.getElementById("nd-gust");
  const elWx    = document.getElementById("nd-wx-intensity");

  const qnh = parseMetarQnh(raw);
  if (elQnh)   elQnh.textContent   = qnh ? `${qnh} hPa` : "---- hPa";
  if (elTrend) elTrend.textContent = parseMetarTrend(raw) || "----";

  // Rafales : worker (m/s) sinon METAR (kt)
  const metarWind = parseMetarWind(raw);
  let gustKt = null;
  if (wx?.wind?.gust != null) gustKt = Math.round(wx.wind.gust * MS_TO_KT);
  else if (metarWind?.gustKt != null) gustKt = metarWind.gustKt;
  if (elGust) elGust.textContent = gustKt != null ? `${gustKt} kt` : "-- kt";

  // Simulation WX RADAR : intensité déduite du vent moyen (km/h)
  const windKmh = (wx?.wind?.speed ?? 0) * MS_TO_KMH;
  const level =
    windKmh > 50 ? { txt: "SEV", bg: "rgba(239,68,68,0.45)" } :
    windKmh > 35 ? { txt: "HVY", bg: "rgba(249,115,22,0.4)" } :
    windKmh > 20 ? { txt: "MOD", bg: "rgba(234,179,8,0.35)" } :
                   { txt: "LGT", bg: "rgba(34,197,94,0.2)" };

  if (elWx) elWx.textContent = wx ? level.txt : "---";

  const radar = document.getElementById("nd-wx-radar");
  if (radar) radar.style.background = wx ? level.bg : "transparent";
}

// ===============================================================
// ND Panel — HDG / TRK / GS / TAS de l'avion sélectionné
// (le vent et les composantes H/R sont gérés par nd-utils.js)
// ===============================================================
function updateNdPanel() {
  if (!selectedHex) return;

  const plane = planeIndex[selectedHex];
  if (!plane) return;

  const p = plane.options.data;
  if (!p) return;

  // Cap et Trajectoire
  const hdg = p.heading || p.true_heading || p.mag_heading || p.track || 0;
  const trk = p.track ?? hdg;

  const hdgNorm = String(Math.round(((hdg % 360) + 360) % 360)).padStart(3, "0");
  const trkNorm = String(Math.round(((trk % 360) + 360) % 360)).padStart(3, "0");

  // GS / TAS en Nœuds
  const gsKt = Math.round(
    p.gs || (p.speed_ms ? p.speed_ms * MS_TO_KT : 0)
  );
  const tasKt = Math.round(gsKt * 1.05);

  const elHdg = document.getElementById("nd-hdg");
  const elTrk = document.getElementById("nd-trk");
  const elGs  = document.getElementById("nd-gs");
  const elTas = document.getElementById("nd-tas");

  if (elHdg) elHdg.innerText = hdgNorm;
  if (elTrk) elTrk.innerText = trkNorm;
  if (elGs)  elGs.innerText  = `${gsKt} kt`;
  if (elTas) elTas.innerText = `${tasKt} kt`;
}

// ===============================================================
// Synchronisation Boussole UI
// ===============================================================
export function updateCompassUI(prefix, windDeg, windSpeedKmh) {
  const needle  = document.getElementById(`${prefix}-compass-needle`);
  const label   = document.getElementById(`${prefix}-compass-label`);
  const loc     = document.getElementById(`${prefix}-compass-loc`);
  const gp      = document.getElementById(`${prefix}-compass-gp`);
  const windVec = document.getElementById(`${prefix}-compass-wind`);

  if (!needle || !label || !loc || !gp || !windVec) return;

  needle.style.transform  = `rotate(${windDeg}deg)`;
  windVec.style.transform = `rotate(${windDeg}deg) translate(-50%, -50%)`;

  // Piste en service (règle unique) et son cap
  const airport = prefix.toUpperCase();
  const runway = pickRunway(airport, windDeg);
  const runwayHeading = RUNWAY_HEADINGS[airport]?.[runway] ?? 0;

  loc.style.transform = `rotate(${runwayHeading}deg)`;
  gp.style.transform  = `rotate(${runwayHeading}deg)`;

  const degStr = String(Math.round(windDeg)).padStart(3, "0");
  label.textContent = `${degStr}° / ${Math.round(windSpeedKmh)} km/h`;
}

// ===============================================================
// Boucle de rafraîchissement ND (1 Hz) — avion sélectionné
// ===============================================================
setInterval(() => {
  if (!selectedHex) return;
  if (!planeIndex[selectedHex]) { clearFPV(); return; }
  updateNdPanel();
  updateFPV(selectedHex);
}, 1000);
