// ===============================================================
// IMPORTS MODULES
// ===============================================================
import { map, initRadarMap, drawApproachDepartureCones } from "./map.js";
import { updateFIDS } from "./fids.js";
import { renderSonometers, renderSonometersALLDynamic, sonoLayer, getAirportWind } from "./sono.js";
import {
  updateWindTrend,
  updateNdWindComponents,
  updateNdSonometersStatus
} from "./nd-utils.js";
import { updateCompassUI, setNdMeteo, refreshNdWeatherPanel } from "./nd.js";
import { pickRunway, parseMetarWind, parseMetarTemp, parseMetarTrend } from "./aviation.js";
import {
  WORKER_BASE_URL,
  AIRPORT_COORDS,
  RUNWAY_HEADINGS,
  FIDS_REFRESH_MS,
  METAR_REFRESH_MS,
  WEATHER_REFRESH_MS
} from "./config.js";

const AIRPORTS = ["EBCI", "EBLG"];
const KT_TO_MS = 0.514444;

// ===============================================================
// ÉTAT GLOBAL CENTRALISÉ
// (valeur initiale "ALL" = bouton « Tous » actif dans index.html)
// ===============================================================
const state = {
  currentAirport: "ALL",
  sonometersEnabled: true,
  activeRunway: null,
  windTrend: { EBLG: [], EBCI: [] },
  metar: {
    EBLG: { windDeg: 0, speedMs: 0 },
    EBCI: { windDeg: 0, speedMs: 0 }
  }
};

// Dernier METAR reçu du worker (le fallback direct VATSIM ne sert que si le worker est muet)
const lastWorkerMetarAt = { EBLG: 0, EBCI: 0 };

// Export pour synchronisation avec les modules ND / UI
window.appState = state;
window.currentAirport = state.currentAirport;
window.activeRunway = state.activeRunway;

// ===============================================================
// FIDS (vols arrivées / départs, calculés par le worker depuis l'ADS-B)
// ===============================================================
export async function refreshFlightsData() {
  try {
    await updateFIDS();
  } catch (err) {
    console.error("Erreur lors du rafraîchissement des vols :", err);
  }
}

// ===============================================================
// INITIALISATION
// ===============================================================
document.addEventListener("DOMContentLoaded", async () => {
  console.log("🚀 Initialisation de l'application Bruit Aéro...");

  // 1. Carte + boutons + rafraîchissements récurrents : en premier, pour
  //    qu'un appel réseau lent ou en échec ne bloque pas le reste.
  initRadarMap();
  setupSonometersToggle();
  setupRecenterButton();

  setInterval(fetchWeatherData, WEATHER_REFRESH_MS);
  setInterval(fetchMetarData, METAR_REFRESH_MS);
  setInterval(refreshFlightsData, FIDS_REFRESH_MS);

  // 2. Chargements initiaux (en parallèle)
  refreshFlightsData();
  await fetchWeatherData(); // met aussi à jour sonomètres + panneau ND
});

window.addEventListener("load", () => {
  setTimeout(() => map?.invalidateSize(), 150);
});

// ===============================================================
// FONCTIONS UTILITAIRES DE SYNCHRONISATION
// ===============================================================
function syncNdWindUI() {
  const apt = state.currentAirport === "ALL" ? "EBLG" : state.currentAirport;

  // Vent SONO (km/h) sinon vent METAR (m/s -> km/h).
  // updateNdWindComponents attend des km/h et convertit lui-même en nœuds.
  const windSono = getAirportWind(apt);
  const windMetar = state.metar[apt];

  let dir = 0;
  let speedKmh = 0;

  if (windSono && windSono.speed > 0) {
    dir = windSono.deg;
    speedKmh = windSono.speed;
  } else if (windMetar) {
    dir = windMetar.windDeg;
    speedKmh = windMetar.speedMs * 3.6;
  }

  updateNdWindComponents(
    apt,
    { windDeg: dir },
    { windDeg: dir },
    speedKmh,
    speedKmh,
    RUNWAY_HEADINGS
  );
}

function updateControlBarButtons(activeAirport) {
  const buttons = document.querySelectorAll(".control-group .airport-icon-btn");
  buttons.forEach(btn => {
    if (btn.id === "btn-recenter") return;
    const onclickAttr = btn.getAttribute("onclick") || "";
    if (onclickAttr.includes(`'${activeAirport}'`)) {
      btn.classList.add("active");
    } else {
      btn.classList.remove("active");
    }
  });
}

/** Cherche un élément par son id principal, sinon par un id alternatif. */
function byIds(...ids) {
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) return el;
  }
  return null;
}

// ===============================================================
// METAR (FALLBACK DIRECT, uniquement si le worker ne répond plus)
// ===============================================================
async function fetchMetarData() {
  await Promise.all(AIRPORTS.map(async (apt) => {
    if (Date.now() - lastWorkerMetarAt[apt] < METAR_REFRESH_MS * 2) return;

    try {
      const res = await fetch(`https://metar.vatsim.net/${apt}`);
      if (res.ok) {
        const text = (await res.text()).trim();
        if (!text) return;
        updateMetarUI(apt, text);
        parseAndApplyMetar(apt, text);
        setNdMeteo(apt, { metar: text, meteo: null });
      }
    } catch (e) {
      console.warn(`Fallback METAR Vatsim échoué pour ${apt}`, e);
    }
  }));
}

// ===============================================================
// MÉTÉO FUSIONNÉE (WORKER CLOUDFLARE)
// ===============================================================
async function fetchWeatherData() {
  await Promise.all(AIRPORTS.map(async (apt) => {
    try {
      const res = await fetch(`${WORKER_BASE_URL}/api/meteo?apt=${apt}`);
      if (!res.ok) return;

      const data = await res.json();
      const prefix = apt.toLowerCase();

      if (data.metar) {
        lastWorkerMetarAt[apt] = Date.now();
        updateMetarUI(apt, data.metar);
        parseAndApplyMetar(apt, data.metar);
      }

      // Données du panneau ND (QNH, tendance, rafales...)
      setNdMeteo(apt, data);

      if (data.meteo) {
        const temp = Math.round(data.meteo.main?.temp ?? 15);
        // wind.speed est en m/s (contrat du worker)
        const windSpeedKmh = Math.round((data.meteo.wind?.speed ?? 0) * 3.6);
        const windDeg = data.meteo.wind?.deg ?? 0;

        const tempEl = byIds(`${prefix}-temp`, `temp-${prefix}`);
        if (tempEl) tempEl.textContent = `${temp}°C`;

        const windEl = byIds(`${prefix}-wind`, `wind-${prefix}`);
        if (windEl) windEl.textContent = `Vent: ${windSpeedKmh} km/h (${windDeg}°)`;

        state.metar[apt] = {
          windDeg,
          speedMs: windSpeedKmh / 3.6
        };

        updateWindTrend(prefix, windSpeedKmh, state.windTrend);
        updateCompassUI(prefix, windDeg, windSpeedKmh);

        autoSelectRunway(apt, windDeg, windSpeedKmh / 3.6);

        if (AIRPORT_COORDS[apt]) {
          drawApproachDepartureCones(apt, AIRPORT_COORDS[apt].lat, AIRPORT_COORDS[apt].lon, windDeg);
        }
      }
    } catch (e) {
      console.error(`Erreur météo ${apt} :`, e);
    }
  }));

  syncNdWindUI();
  updateRunwaySonometers();
}

/**
 * Analyse le texte METAR brut pour extraire la température et le vent.
 */
function parseAndApplyMetar(apt, metarRaw) {
  if (!metarRaw) return;

  const prefix = apt.toLowerCase();

  // Température (ex: 17/07 -> 17°C) — uniquement si rien n'est encore affiché
  const temp = parseMetarTemp(metarRaw);
  const tempEl = byIds(`${prefix}-temp`, `temp-${prefix}`);
  if (temp !== null && tempEl && tempEl.textContent.includes("--")) {
    tempEl.textContent = `${temp}°C`;
  }

  // Vent (ex: 19006KT, 19006G18KT) — le vent variable (VRB) ne donne pas de direction
  const wind = parseMetarWind(metarRaw);
  if (wind && wind.dirDeg !== null) {
    const windSpeedMs = wind.speedKt * KT_TO_MS;
    state.metar[apt] = { windDeg: wind.dirDeg, speedMs: windSpeedMs };
    autoSelectRunway(apt, wind.dirDeg, windSpeedMs);
  }
}

function updateMetarUI(apt, metarRaw) {
  const prefix = apt.toLowerCase();
  const el = byIds(`${prefix}-metar`, `metar-${prefix}`);
  if (!el) return;

  el.textContent = metarRaw;

  const trendEl = byIds(`${prefix}-metar-trend`, `trend-${prefix}`);
  if (trendEl) trendEl.textContent = parseMetarTrend(metarRaw) || "NOSIG";
}

// ===============================================================
// AUTO-SÉLECTION DE PISTE (règle unique : vent de face maximal)
// ===============================================================
function autoSelectRunway(airport, windDeg, windSpeedMs) {
  const runway = pickRunway(airport, windDeg);
  if (!runway) return;

  const prefix = airport.toLowerCase();
  const el = byIds(`${prefix}-runway`, `rwy-${prefix}`);
  if (el) el.textContent = `Piste ${runway}`;
}

// ===============================================================
// SONOMÈTRES
// ===============================================================
function updateRunwaySonometers() {
  if (!state.sonometersEnabled) {
    if (map.hasLayer(sonoLayer)) map.removeLayer(sonoLayer);
    updateNdSonometersStatus(false, sonoLayer);
    return;
  }

  if (!map.hasLayer(sonoLayer)) map.addLayer(sonoLayer);

  const rwyEBLG = pickRunway("EBLG", state.metar.EBLG.windDeg);
  const rwyEBCI = pickRunway("EBCI", state.metar.EBCI.windDeg);

  state.activeRunway = state.currentAirport === "EBLG" ? rwyEBLG : rwyEBCI;
  window.activeRunway = state.activeRunway;

  renderSonometers("EBLG", rwyEBLG);
  renderSonometers("EBCI", rwyEBCI);

  updateNdSonometersStatus(true, sonoLayer);
}

// ===============================================================
// FILTRE AÉROPORT
// ===============================================================
window.filterAirportView = function (airport) {
  state.currentAirport = airport;
  window.currentAirport = airport;

  if (airport === "ALL") {
    renderSonometersALLDynamic();
    const target = AIRPORT_COORDS.ALL;
    map.setView([target.lat, target.lon], 8, { animate: true });
  } else {
    syncNdWindUI();
    if (state.sonometersEnabled) updateRunwaySonometers();

    const target = AIRPORT_COORDS[airport];
    if (target) map.setView([target.lat, target.lon], 11, { animate: true });
  }

  refreshNdWeatherPanel();
  refreshFlightsData();
  updateNdSonometersStatus(state.sonometersEnabled, sonoLayer);
  updateControlBarButtons(airport);
};

// ===============================================================
// TOGGLE SONOMÈTRES
// ===============================================================
function setupSonometersToggle() {
  const bar = document.querySelector(".control-bar-inline");
  if (!bar) return;

  const btn = document.createElement("button");
  btn.className = "airport-icon-btn active";
  btn.style.marginLeft = "10px";
  btn.innerHTML = "🎧 Sonomètres";

  btn.onclick = () => {
    state.sonometersEnabled = !state.sonometersEnabled;
    btn.classList.toggle("active", state.sonometersEnabled);

    if (state.sonometersEnabled) {
      if (!map.hasLayer(sonoLayer)) map.addLayer(sonoLayer);
      state.currentAirport === "ALL" ? renderSonometersALLDynamic() : updateRunwaySonometers();
    } else {
      if (map.hasLayer(sonoLayer)) map.removeLayer(sonoLayer);
    }

    updateNdSonometersStatus(state.sonometersEnabled, sonoLayer);
    syncNdWindUI();
  };

  bar.appendChild(btn);
}

// ===============================================================
// RECENTER
// ===============================================================
function setupRecenterButton() {
  const btn = document.getElementById("btn-recenter");
  if (!btn) return;

  btn.onclick = () => {
    const target = AIRPORT_COORDS[state.currentAirport] || AIRPORT_COORDS.ALL;
    const zoom = state.currentAirport === "ALL" ? 8 : 11;
    map.setView([target.lat, target.lon], zoom, { animate: true });
  };
}

// ===============================================================
// EXPORTS
// ===============================================================
export {
  fetchWeatherData,
  fetchMetarData,
  autoSelectRunway,
  state,
  updateControlBarButtons
};
