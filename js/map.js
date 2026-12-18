// ===============================================================
// map.js — Radar ADS‑B + ND Airbus PRO+++ (Optimisé)
// ===============================================================

import { sonoLayer } from "./sono.js";
import { ILS_CONFIG } from "./config-ILS.js";
import { pickRunway } from "./aviation.js";
import { planeIcon, planeHeading, setPlaneHeading } from "./plane-icon.js";
import {
  ILS_CONE_LENGTH,
  ILS_CONE_SPREAD,
  RADAR_REFRESH_MS,
  AIRPORT_COORDS,
  WORKER_BASE_URL
} from "./config.js";

import {
  centerOnAircraft,
  highlightAircraft,
  updateFPV,
  setSelectedAircraft
} from "./nd.js";

// ===============================================================
// GLOBALS
// ===============================================================
export let map = null;

export const planesLayer = L.layerGroup();
export const planeIndex = {};

if (!window.ilsLayers) window.ilsLayers = {};

// ===============================================================
// 1. INITIALISATION DE LA CARTE
// ===============================================================
export function initRadarMap() {
  if (map) return map;

  map = L.map("map", {
    preferCanvas: true,
    zoomControl: false,
    worldCopyJump: true
  }).setView(
    [AIRPORT_COORDS.ALL.lat, AIRPORT_COORDS.ALL.lon],
    8
  );

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "© OpenStreetMap"
  }).addTo(map);

  planesLayer.addTo(map);
  sonoLayer.addTo(map);

  setTimeout(() => map.invalidateSize(), 200);

  // La carte occupe la colonne de droite : on recalcule sa taille si la mise en page change
  // (chargement tardif du CSS, redimensionnement de la fenêtre, passage mobile/desktop).
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById("map"));
  }

  // Le radar ne démarre qu'une fois la carte créée (sinon map === null)
  updateRadar();
  setInterval(updateRadar, RADAR_REFRESH_MS);

  return map;
}

// ===============================================================
// 2. RADAR ADS‑B
// ===============================================================
export async function updateRadar() {
  if (!map) return;

  try {
    const res = await fetch(
      `${WORKER_BASE_URL}/api/adsb?airport=ALL`,
      { cache: "no-store" }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const active = new Set();

    for (const p of (data.aircraft || [])) {
      if (!p.hex || p.lat == null || p.lon == null) continue;

      active.add(p.hex);

      let marker = planeIndex[p.hex];

      // Création du marqueur avion : icône d'avion orientée selon son cap
      if (!marker) {
        marker = L.marker([p.lat, p.lon], {
          icon: planeIcon(planeHeading(p)),
          keyboard: false // pas de cadre de focus autour de l'icône
        });

        marker.options.data = p;

        marker.on("click", () => {
          centerOnAircraft(p.hex);
          highlightAircraft(p.hex);
          setSelectedAircraft(p.hex);
          updateFPV(p.hex);
        });

        planesLayer.addLayer(marker);
        planeIndex[p.hex] = marker;
      }

      // Mise à jour position + data
      marker.setLatLng([p.lat, p.lon]);
      marker.options.data = p;
      setPlaneHeading(marker, planeHeading(p));
    }

    // Suppression des avions disparus
    for (const hex in planeIndex) {
      if (!active.has(hex)) {
        planesLayer.removeLayer(planeIndex[hex]);
        delete planeIndex[hex];
      }
    }

  } catch (err) {
    console.error("Erreur radar ADS‑B:", err);
  }
}

// ===============================================================
// 3. ILS — Cône + LOC + Glidepath 3°
// ===============================================================
const M_PER_DEG_LAT = 111320;

/** Point situé à `meters` du point de départ dans la direction `bearingDeg` (correction cos(lat) en longitude). */
function offsetPoint([lat, lon], bearingDeg, meters) {
  const b = bearingDeg * Math.PI / 180;
  const dLat = Math.cos(b) * meters / M_PER_DEG_LAT;
  const dLon = Math.sin(b) * meters / (M_PER_DEG_LAT * Math.cos(lat * Math.PI / 180));
  return [lat + dLat, lon + dLon];
}

export function drawApproachDepartureCones(airport, lat, lon, windDeg) {

  // Nettoyage ancien ILS
  const layers = window.ilsLayers[airport] || [];
  layers.forEach(layer => map.removeLayer(layer));
  window.ilsLayers[airport] = [];

  // Piste active (règle unique : vent de face maximal)
  const runway = pickRunway(airport, windDeg);
  const ils = ILS_CONFIG[airport]?.runways[runway];
  if (!ils) return;

  const threshold = [ils.threshold.lat, ils.threshold.lon];

  // Axe d'approche : à l'opposé du cap d'atterrissage, en amont du seuil
  const approachHeading = (ils.heading + 180) % 360;

  // ---------------------------------------------------------------
  // CÔNE ILS
  // ---------------------------------------------------------------
  const apex = offsetPoint(threshold, approachHeading, ILS_CONE_LENGTH);
  const halfWidth = ILS_CONE_SPREAD * M_PER_DEG_LAT;
  const left  = offsetPoint(apex, approachHeading - 90, halfWidth);
  const right = offsetPoint(apex, approachHeading + 90, halfWidth);

  const coneLayers = [
    { opacity: 0.35, weight: 3 },
    { opacity: 0.22, weight: 2 },
    { opacity: 0.12, weight: 1 }
  ];

  for (const layer of coneLayers) {
    const poly = L.polygon([threshold, left, right], {
      color: "#38bdf8",
      weight: layer.weight,
      opacity: layer.opacity,
      fillOpacity: layer.opacity * 0.6,
      smoothFactor: 1
    }).addTo(map);

    window.ilsLayers[airport].push(poly);
  }

  // ---------------------------------------------------------------
  // LOCALIZER (LOC)
  // ---------------------------------------------------------------
  const locStart = [ils.loc.lat, ils.loc.lon];
  const locEnd = offsetPoint(locStart, approachHeading, ILS_CONE_LENGTH);

  const locLine = L.polyline([locStart, locEnd], {
    color: "#f87171",
    weight: 3,
    opacity: 0.9
  }).addTo(map);

  window.ilsLayers[airport].push(locLine);

  // ---------------------------------------------------------------
  // GLIDEPATH 3° (FAF -> Seuil)
  // ---------------------------------------------------------------
  const gp = ils.glidepath;
  const fafPoint = offsetPoint(threshold, approachHeading, gp.fafDistanceNm * 1852);

  const gpLine = L.polyline([threshold, fafPoint], {
    color: "#22c55e",
    weight: 3,
    dashArray: "6,6",
    opacity: 0.9
  }).addTo(map);

  window.ilsLayers[airport].push(gpLine);
}
