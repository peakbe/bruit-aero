// ===============================================================
// FIDS Unifié — EBCI + EBLG (Worker FIDS ADS-B)
// ===============================================================

import { centerOnAircraft, highlightAircraft, setSelectedAircraft } from "./nd.js";
import { WORKER_BASE_URL } from "./config.js";

const API_BASE = `${WORKER_BASE_URL}/api/fids-adsb`;
const AIRPORTS = ["EBCI", "EBLG"];

let fidsFilter = "all"; // all | arr | dep

// Derniers résultats reçus : permet de changer de filtre sans refaire d'appel réseau
const lastResults = {
  EBCI: { arrivals: [], departures: [] },
  EBLG: { arrivals: [], departures: [] }
};

// Les callsigns ADS-B sont des données non fiables : on n'injecte jamais de HTML brut
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
}

// ===============================================================
// Filtre Arr / Dep / All
// ===============================================================
window.setFidsFilter = function (filter) {
  fidsFilter = filter;

  document.querySelectorAll(".fids-btn").forEach(btn =>
    btn.classList.remove("active")
  );

  const activeBtn = document.querySelector(`button[onclick="setFidsFilter('${filter}')"]`);
  if (activeBtn) activeBtn.classList.add("active");

  renderAll();
};

// ===============================================================
// 1. Récupération FIDS via Worker
// ===============================================================
async function fetchFIDS(icao) {
  try {
    const res = await fetch(`${API_BASE}?airport=${icao}`, { cache: "no-store" });
    if (!res.ok) {
      console.error("FIDS HTTP error", res.status);
      return null; // on conserve les derniers résultats connus
    }

    const data = await res.json();

    return {
      arrivals: Array.isArray(data.arrivals) ? data.arrivals : [],
      departures: Array.isArray(data.departures) ? data.departures : []
    };

  } catch (err) {
    console.error("Erreur FIDS dyn:", err);
    return null;
  }
}

// ===============================================================
// 2. Mise à jour globale FIDS
// ===============================================================
export async function updateFIDS() {
  const results = await Promise.all(AIRPORTS.map(fetchFIDS));

  AIRPORTS.forEach((icao, i) => {
    if (results[i]) lastResults[icao] = results[i];
  });

  renderAll();
}

function renderAll() {
  AIRPORTS.forEach(icao => {
    const { arrivals, departures } = lastResults[icao];
    renderFIDS(icao, arrivals, departures);
  });
}

// ===============================================================
// 3. Rendu HTML des vols
// ===============================================================
function renderFIDS(icao, arrivals, departures) {
  const container = document.getElementById(icao === "EBCI" ? "fids-ebci" : "fids-eblg");
  if (!container) return;

  container.innerHTML = "";

  // Sélection liste selon filtre (copie : le tri ne modifie pas les données mémorisées)
  const list =
    fidsFilter === "arr" ? [...arrivals] :
    fidsFilter === "dep" ? [...departures] :
    [...arrivals, ...departures];

  // Tri par distance croissante (les plus proches en premier)
  list.sort((a, b) => parseFloat(a.distNm || 999) - parseFloat(b.distNm || 999));

  // Limite aux 20 premiers résultats
  const rows = list.slice(0, 20);

  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "color:#64748b; padding:10px; text-align:center;";
    empty.textContent = "Aucun vol détecté";
    container.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();

  for (const f of rows) {
    const div = document.createElement("div");
    const status = f.status || "Programmé";

    // Classification des styles Airbus PRO+++
    let cssClass = "fids-dep airbus-green";

    if (/approche/i.test(status)) cssClass = "fids-app airbus-green";
    else if (/montée/i.test(status)) cssClass = "fids-up airbus-green";
    else if (/sol/i.test(status)) cssClass = "fids-gnd airbus-green";
    else if (/annul/i.test(status)) cssClass = "fids-cnl airbus-red";
    else if (/arrivée prévue/i.test(status)) cssClass = "fids-app airbus-amber";
    else if (/départ probable/i.test(status)) cssClass = "fids-up airbus-amber";

    div.className = `fids-row ${cssClass}`;

    // Structure HTML de la rangée (toutes les valeurs sont échappées)
    div.innerHTML = `
      <span class="fids-time">${esc(f.time || "--:--")}</span>
      <span class="fids-flight">${esc(f.flight || "???")}</span>
      <span class="fids-dest">${esc(f.city || "?")}</span>
      <span class="fids-status">${esc(status)}</span>
      <span class="fids-extra">
        ${f.distNm ? `${esc(f.distNm)} NM` : ""}
        ${f.altFt ? ` / ${esc(f.altFt)} ft` : ""}
      </span>
    `;

    // Interaction au clic avec le ND Airbus
    if (f.hex) {
      div.addEventListener("click", () => {
        centerOnAircraft(f.hex);
        highlightAircraft(f.hex);
        setSelectedAircraft(f.hex);
      });
    }

    frag.appendChild(div);
  }

  container.appendChild(frag);
}
