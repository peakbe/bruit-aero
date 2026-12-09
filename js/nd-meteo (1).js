// ===============================================================
// nd-meteo.js — Fusion METAR + TAF + SONO pour ND Airbus PRO+++
// ===============================================================

import { WORKER_BASE_URL } from "./config.js";
import { getAirportWind } from "./sono.js";
import { drawCompass } from "./nd-compass.js";

// ===============================================================
// 1. Fetch METAR / TAF via Worker
// ===============================================================
async function fetchMeteo(apt) {
  try {
    const res = await fetch(`${WORKER_BASE_URL}/api/meteo?apt=${apt}`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function fetchTaf(apt) {
  try {
    const res = await fetch(`${WORKER_BASE_URL}/api/taf?apt=${apt}`);
    if (!res.ok) return { raw: null };

    const raw = await res.text();
    return { raw };
  } catch {
    return { raw: null };
  }
}

// ===============================================================
// 2. Décodage TAF — version courte PRO+++
// ===============================================================
function decodeTaf(raw) {
  if (!raw) return "TAF indisponible";

  const tempo = raw.match(/TEMPO\s+.*?(\d{4})/);
  const prob  = raw.match(/PROB(\d{2})/);

  return [
    prob  ? `Probabilité ${prob[1]}%` : null,
    tempo ? `TEMPO → visibilité ${tempo[1]} m` : null
  ].filter(Boolean).join(" — ") || "Tendance stable";
}

// ===============================================================
// 3. Fusion vent SONO + METAR PRO+++
// ===============================================================
// Moyenne pondérée de deux directions sur le cercle (350° et 10° -> 0°, pas 180°)
function blendDeg(a, wa, b, wb) {
  const r = d => d * Math.PI / 180;
  const x = wa * Math.sin(r(a)) + wb * Math.sin(r(b));
  const y = wa * Math.cos(r(a)) + wb * Math.cos(r(b));
  return Math.round((Math.atan2(x, y) * 180 / Math.PI + 360) % 360);
}

function fuseWind(apt, meteo) {
  const sono = getAirportWind(apt);

  const metarWind = meteo?.meteo?.wind || null;

  const metarDeg = metarWind?.deg ?? null;
  // Le worker renvoie le vent en m/s -> nœuds (kt) : m/s * 1.94384
  const metarSpdMs = metarWind?.speed ?? null;
  const metarSpdKt = metarSpdMs != null ? metarSpdMs * 1.94384 : null; // 0 m/s = calme, pas "absent"

  const sonoDeg = sono?.deg ?? null;
  const sonoSpdKt = sono?.speed ? sono.speed / 1.852 : null;

  const fusedDeg = blendDeg(
    metarDeg ?? sonoDeg ?? 0, 0.7,
    sonoDeg ?? metarDeg ?? 0, 0.3
  );

  const fusedSpdKt = Math.round(
    (metarSpdKt ?? sonoSpdKt ?? 0) * 0.7 +
    (sonoSpdKt ?? metarSpdKt ?? 0) * 0.3
  );

  return {
    deg: fusedDeg,
    spdKt: fusedSpdKt
  };
}

// ===============================================================
// 4. Rendu ND Airbus pour un aéroport
// ===============================================================
export async function renderNDForAirport(apt) {

  const meteo = await fetchMeteo(apt);
  const taf   = await fetchTaf(apt);

  const fusedWind = fuseWind(apt, meteo);

  // Envoi du vent fusionné en nœuds (kts) vers le composant boussole
  drawCompass(
    `compass-${apt.toLowerCase()}`,
    fusedWind.deg,
    fusedWind.spdKt
  );

  const metarEl = document.getElementById(`metar-${apt.toLowerCase()}`);
  if (metarEl) {
    metarEl.textContent = meteo?.metar || "METAR indisponible";
  }

  const tafEl = document.getElementById(`taf-${apt.toLowerCase()}`);
  if (tafEl) {
    tafEl.textContent = taf?.raw
      ? decodeTaf(taf.raw)
      : "TAF non publié";
  }
}
