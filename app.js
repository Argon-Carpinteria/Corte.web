window.__clipscoutReady = true;

import { parseDuration, plan, planToMarkdown, planToCutSheet, planToEdl, planToFcpXml, planToMarkers, fmtClock, Cancelled } from "./core.js";
import { PROVIDERS } from "./llm.js";
import { transcribeFile } from "./transcribe.js";

const $ = (id) => document.getElementById(id);
const K = {
  apiKey: "clipscout.apiKey",
  model: "clipscout.model",
  zaiModel: "clipscout.zaiModel",
  proxyToken: "clipscout.proxyToken",
  provider: "clipscout.provider",
  transcript: "clipscout.transcript",
  context: "clipscout.context",
  fps: "clipscout.fps",
  tcOffset: "clipscout.tcOffset",
  history: "clipscout.history",
};
const DEFAULT_GEMINI = "gemini-2.5-flash";
const DEFAULT_ZAI = "glm-5.4";
const DEFAULT_OFFSET = "01:00:00:00";
const EST_SECONDS_PER_STEP = { gemini: 40, zai: 120 };

const state = {
  tFile: null,
  tCancel: null,
  tBusy: false,
  pFileTranscript: null,
  pCancel: null,
  pBusy: false,
  lastResult: null,
  lastMarkdown: "",
  lastCutSheet: "",
  lastEdl: "",
  lastXml: "",
  lastStem: "plan",
  pReal: 0,
  pMsg: "",
  pTick: null,
  pStepStart: 0,
  pEstStep: 40,
  pSteps: 3,
};

// ================= Pestañas =================
document.querySelectorAll(".tab").forEach((btn) =>
  btn.addEventListener("click", () => showTab(btn.dataset.tab))
);

function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("is-active", p.id === `tab-${name}`));
  if (name === "plan") refreshPlanSource();
  if (name === "history") renderHistory();
}

// ================= Ajustes =================
function bindSetting(inputId, storageKey, fallback = "") {
  const el = $(inputId);
  el.value = localStorage.getItem(storageKey) || fallback;
  el.addEventListener("input", () => {
    localStorage.setItem(storageKey, el.value.trim());
    say($("settingsStatus"), "Guardado en este iPad.");
  });
}

bindSetting("apiKey", K.apiKey);
bindSetting("model", K.model, DEFAULT_GEMINI);
bindSetting("zaiModel", K.zaiModel, DEFAULT_ZAI);
bindSetting("proxyToken", K.proxyToken);

$("saveSettings").onclick = () => {
  localStorage.setItem(K.apiKey, $("apiKey").value.trim());
  localStorage.setItem(K.model, $("model").value.trim() || DEFAULT_GEMINI);
  localStorage.setItem(K.zaiModel, $("zaiModel").value.trim() || DEFAULT_ZAI);
  localStorage.setItem(K.proxyToken, $("proxyToken").value.trim());
  say($("settingsStatus"), "Ajustes guardados en este iPad.");
};

$("clearTranscript").onclick = () => {
  localStorage.removeItem(K.transcript);
  state.pFileTranscript = null;
  $("pFile").value = "";
  refreshPlanSource();
  say($("settingsStatus"), "Transcripción guardada borrada.");
};

// ================= Transcribir (siempre con Gemini) =================
$("tFile").addEventListener("change", () => {
  state.tFile = $("tFile").files[0] || null;
  $("tFileName").textContent = state.tFile ? state.tFile.name : "Elegir archivo";
  if (state.tFile) {
    say($("tStatus"), `${(state.tFile.size / 1048576).toFixed(0)} MB listos para transcribir.`);
  }
});

$("tRun").onclick = async () => {
  if (state.tBusy) return;
  const apiKey = (localStorage.getItem(K.apiKey) || "").trim();
  if (!apiKey) return say($("tStatus"), "Primero guarda tu clave de Gemini en Ajustes.", true);
  if (!state.tFile) return say($("tStatus"), "Elige primero un archivo de audio o video.", true);

  const cancel = { cancelled: false };
  state.tCancel = cancel;
  state.tBusy = true;
  setBusy("t", true);
  $("tResultCard").hidden = true;

  try {
    const transcript = await transcribeFile({
      apiKey,
      model: localStorage.getItem(K.model) || DEFAULT_GEMINI,
      file: state.tFile,
      lang: $("tLang").value,
      cancel,
      onProgress: (frac, msg) => progress("t", frac, msg),
    });
    saveTranscript(transcript);
    $("tSummary").textContent =
      `${transcript.segments.length} segmentos · ${fmtClock(transcript.duration)} · guardada en este iPad`;
    $("tResultCard").hidden = false;
    progress("t", 1, "Transcripción lista");
  } catch (e) {
    if (isCancel(e)) {
      say($("tStatus"), "Cancelado. Si vuelves a pulsar Transcribir, el archivo ya subido se reutiliza.");
    } else {
      say($("tStatus"), e.message || String(e), true);
    }
  } finally {
    state.tBusy = false;
    setBusy("t", false);
  }
};

$("tCancel").onclick = () => {
  if (state.tCancel) state.tCancel.cancelled = true;
  $("tCancel").disabled = true;
  say($("tStatus"), "Cancelando…");
};

$("tToPlan").onclick = () => showTab("plan");

$("tDownload").onclick = () => {
  const t = readStoredTranscript();
  if (!t) return;
  download(`${stem(t.source)}.transcript.json`, JSON.stringify(t, null, 2), "application/json");
};

function saveTranscript(transcript) {
  try {
    localStorage.setItem(K.transcript, JSON.stringify(transcript));
  } catch {
    say($("tStatus"),
      "La transcripción es demasiado grande para guardarla en Safari. Usa Descargar .transcript.json.",
      true);
  }
}

// ================= Planificar =================
$("pContext").value = localStorage.getItem(K.context) || "";
$("pContext").addEventListener("input", () => {
  localStorage.setItem(K.context, $("pContext").value);
});

$("pFps").value = localStorage.getItem(K.fps) || "30";
$("pFps").addEventListener("change", () => {
  localStorage.setItem(K.fps, $("pFps").value);
});

$("pOffset").value = localStorage.getItem(K.tcOffset) || DEFAULT_OFFSET;
$("pOffset").addEventListener("change", () => {
  localStorage.setItem(K.tcOffset, currentOffset());
  rebuildOutputs();
});

$("pProvider").value = localStorage.getItem(K.provider) || "gemini";
$("pProvider").addEventListener("change", () => {
  localStorage.setItem(K.provider, $("pProvider").value);
});

$("pFile").addEventListener("change", async () => {
  const f = $("pFile").files[0];
  state.pFileTranscript = null;
  if (f) {
    try {
      const t = JSON.parse(await f.text());
      if (!Array.isArray(t?.segments) || !t.segments.length) throw new Error("sin segmentos");
      state.pFileTranscript = t;
      say($("pStatus"), "Transcripción del archivo cargada.");
    } catch {
      say($("pStatus"), "Ese archivo no es una transcripción válida de ClipScout.", true);
    }
  }
  refreshPlanSource();
});

function analysisSettings() {
  const provider = $("pProvider").value === "zai" ? "zai" : "gemini";
  if (provider === "zai") {
    return {
      provider,
      apiKey: "",
      model: (localStorage.getItem(K.zaiModel) || DEFAULT_ZAI).trim(),
      minInterval: 4,
      maxRetries: 4,
      mapWindowMinutes: 15,
    };
  }
  return {
    provider,
    apiKey: (localStorage.getItem(K.apiKey) || "").trim(),
    model: (localStorage.getItem(K.model) || DEFAULT_GEMINI).trim(),
    minInterval: 6,
    maxRetries: 4,
    mapWindowMinutes: 15,
  };
}

$("pRun").onclick = async () => {
  if (state.pBusy) return;
  say($("pStatus"), "Preparando…");

  let req;
  let transcript;
  let settings;
  try {
    settings = analysisSettings();
    const name = PROVIDERS[settings.provider].label;
    if (settings.provider === "gemini" && !settings.apiKey) {
      throw new Error(`Guarda la clave de ${name} en Ajustes y vuelve a pulsar.`);
    }
    if (settings.provider === "zai" && !(localStorage.getItem(K.proxyToken) || "").trim()) {
      throw new Error("Guarda el código del proxy de z.ai en Ajustes y vuelve a pulsar.");
    }
    transcript = currentTranscript();
    if (!transcript) throw new Error("No hay transcripción. Genera una en la pestaña Transcribir o elige un archivo.");
    req = {
      format: $("pFormat").value,
      fps: Number($("pFps").value),
      targetSeconds: parseDuration($("pDuration").value),
      tolerance: 0.1,
      notes: $("pNotes").value.trim(),
      context: $("pContext").value.trim(),
    };
  } catch (e) {
    return say($("pStatus"), e.message || String(e), true);
  }

  const cancel = { cancelled: false };
  state.pCancel = cancel;
  state.pBusy = true;
  setBusy("p", true);
  setExportButtons(false);
  $("pOutput").value = "Procesando…";
  $("pMarkers").innerHTML = "";
  startPlanTicker(settings.provider);

  try {
    const result = await plan(transcript, req, {
      settings,
      cancel,
      onProgress: (done, total, msg) => onPlanStep(total ? done / total : 0, msg),
    });
    state.lastResult = result;
    state.lastStem = `${stem(transcript.source)}.${req.format}-${Math.round(req.targetSeconds)}s.${req.fps}fps.${settings.provider}.plan`;
    rebuildOutputs();
    setExportButtons(true);
    saveToHistory(state.lastStem, state.lastMarkdown, state.lastCutSheet, state.lastEdl, state.lastXml);
    finishPlan(`Listo: ${result.cuts.length} cortes · ${Math.round(result.totalSeconds)} s estimados`);
  } catch (e) {
    $("pOutput").value = "";
    if (isCancel(e)) {
      say($("pStatus"), "Cancelado.");
    } else {
      say($("pStatus"), `Error: ${e.message || e}`, true);
    }
    stopPlanTicker();
    $("pProgress").value = 0;
  } finally {
    stopPlanTicker();
    state.pBusy = false;
    setBusy("p", false);
  }
};

$("pCancel").onclick = () => {
  if (state.pCancel) state.pCancel.cancelled = true;
  $("pCancel").disabled = true;
  say($("pStatus"), "Cancelando…");
};

function setExportButtons(enabled) {
  for (const id of ["pCopy", "pDownload", "pSheet", "pEdl", "pXml"]) $(id).disabled = !enabled;
}

// Regenera hoja, EDL, XML y marcadores según el timecode de inicio actual.
function rebuildOutputs() {
  if (!state.lastResult) return;
  const off = currentOffset();
  const r = state.lastResult;
  const stemName = stem(r.source);
  state.lastMarkdown = planToMarkdown(r, off);
  state.lastCutSheet = planToCutSheet(r, off);
  state.lastEdl = planToEdl(r, stemName, off);
  state.lastXml = planToFcpXml(r, stemName);
  $("pOutput").value = state.lastMarkdown;
  renderMarkers(off);
}

function currentOffset() {
  const v = ($("pOffset").value || "").trim();
  return /^\d{1,2}:\d{2}:\d{2}[:;]\d{2}$/.test(v) ? v : DEFAULT_OFFSET;
}

function renderMarkers(off) {
  const box = $("pMarkers");
  box.innerHTML = "";
  if (!state.lastResult) return;
  const markers = planToMarkers(state.lastResult, off);
  markers.forEach((m, idx) => {
    const row = document.createElement("div");
    row.className = "history-row";
    const info = document.createElement("p");
    info.className = "hint";
    info.textContent = `${idx + 1}. ${m.tc} · ${m.name}`;
    const btn = document.createElement("button");
    btn.className = "secondary";
    btn.textContent = "Copiar timecode";
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(m.tc);
        say($("pStatus"), `Copiado ${m.tc}. Pégalo en el cabezal de Resolve.`);
      } catch {
        say($("pStatus"), `Timecode: ${m.tc}`);
      }
    };
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(btn);
    row.append(info, actions);
    box.append(row);
  });
}

// Barra progresiva: avanza con el tiempo dentro de cada tramo y nunca pasa del 99 % hasta terminar.
function onPlanStep(frac, msg) {
  state.pReal = Math.max(0, Math.min(1, frac));
  state.pMsg = msg;
  state.pStepStart = Date.now();
  renderPlanProgress();
}

function displayFraction() {
  if (state.pReal >= 1) return 1;
  const perStep = 1 / Math.max(1, state.pSteps);
  const elapsed = (Date.now() - state.pStepStart) / 1000;
  const within = 0.95 * (1 - Math.exp(-elapsed / state.pEstStep));
  return Math.min(state.pReal + perStep * within, 0.99);
}

function renderPlanProgress() {
  const frac = displayFraction();
  $("pProgress").value = frac;
  const pct = (frac * 100).toFixed(1);
  const secs = Math.floor((Date.now() - state.pStepStart) / 1000);
  const waiting = state.pBusy && state.pReal < 1 ? `  · tramo activo: ${secs} s` : "";
  say($("pStatus"), `${pct} %  ${state.pMsg}${waiting}`);
}

function startPlanTicker(provider) {
  stopPlanTicker();
  state.pReal = 0;
  state.pMsg = "Preparando…";
  state.pStepStart = Date.now();
  state.pEstStep = EST_SECONDS_PER_STEP[provider] || 40;
  state.pSteps = 3;
  state.pTick = setInterval(renderPlanProgress, 500);
  renderPlanProgress();
}

function finishPlan(msg) {
  stopPlanTicker();
  $("pProgress").value = 1;
  say($("pStatus"), `100 %  ${msg}`);
}

function stopPlanTicker() {
  if (state.pTick) clearInterval(state.pTick);
  state.pTick = null;
}

$("pCopy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(state.lastMarkdown);
    say($("pStatus"), "Hoja de ruta copiada.");
  } catch {
    $("pOutput").select();
    document.execCommand("copy");
    say($("pStatus"), "Copiada.");
  }
};

$("pDownload").onclick = () => {
  download(`${state.lastStem}.md`, state.lastMarkdown, "text/markdown;charset=utf-8");
};

$("pSheet").onclick = () => {
  download(`${state.lastStem}.hoja-corte.txt`, state.lastCutSheet, "text/plain;charset=utf-8");
};

$("pEdl").onclick = () => {
  download(`${state.lastStem}.edl`, state.lastEdl, "text/plain;charset=utf-8");
};

$("pXml").onclick = () => {
  download(`${state.lastStem}.xml`, state.lastXml, "application/xml;charset=utf-8");
};

// ================= Historial =================
function readHistory() {
  try {
    return JSON.parse(localStorage.getItem(K.history) || "[]");
  } catch {
    return [];
  }
}

function saveToHistory(name, markdown, cutSheet, edl, xml) {
  const list = readHistory();
  list.unshift({ name, date: new Date().toISOString(), markdown, cutSheet, edl, xml });
  localStorage.setItem(K.history, JSON.stringify(list.slice(0, 20)));
}

function renderHistory() {
  const box = $("historyList");
  box.innerHTML = "";
  const list = readHistory();
  if (!list.length) {
    box.textContent = "Todavía no hay planes guardados.";
    return;
  }
  list.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "history-row";
    const info = document.createElement("p");
    info.className = "hint";
    info.textContent = `${new Date(item.date).toLocaleString("es")} · ${item.name}`;

    const makeBtn = (text, cls, fn) => {
      const b = document.createElement("button");
      b.className = cls;
      b.textContent = text;
      b.onclick = fn;
      return b;
    };
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(
      makeBtn("MD", "secondary", () => download(`${item.name}.md`, item.markdown, "text/markdown;charset=utf-8")),
      makeBtn("Hoja", "secondary", () => download(`${item.name}.hoja-corte.txt`, item.cutSheet, "text/plain;charset=utf-8")),
      makeBtn("EDL", "secondary", () => download(`${item.name}.edl`, item.edl, "text/plain;charset=utf-8")),
      makeBtn("XML", "secondary", () => download(`${item.name}.xml`, item.xml, "application/xml;charset=utf-8")),
      makeBtn("Borrar", "danger", () => {
        const l = readHistory();
        l.splice(idx, 1);
        localStorage.setItem(K.history, JSON.stringify(l));
        renderHistory();
      }),
    );
    row.append(info, actions);
    box.append(row);
  });
}

$("clearHistory").onclick = () => {
  localStorage.removeItem(K.history);
  renderHistory();
};

// ================= Helpers =================
function currentTranscript() {
  return state.pFileTranscript || readStoredTranscript();
}

function refreshPlanSource() {
  const t = currentTranscript();
  if (!t) {
    $("pSource").textContent = "No hay transcripción. Genera una en la pestaña Transcribir o elige un archivo.";
    return;
  }
  const origin = state.pFileTranscript ? "archivo elegido" : "generada en esta app";
  $("pSource").textContent =
    `${t.source} · ${t.segments.length} segmentos · ${fmtClock(t.duration)} (${origin})`;
}

function readStoredTranscript() {
  try {
    return JSON.parse(localStorage.getItem(K.transcript) || "null");
  } catch {
    return null;
  }
}

function isCancel(e) {
  return e?.name === "CancelledError" || e instanceof Cancelled;
}

function progress(prefix, frac, msg) {
  const value = Math.max(0, Math.min(1, frac));
  $(`${prefix}Progress`).value = value;
  say($(`${prefix}Status`), `${Math.round(value * 100)} %  ${msg}`);
}

function say(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", isError);
}

function setBusy(prefix, busy) {
  const inputs = prefix === "t"
    ? ["tFile", "tLang"]
    : ["pProvider", "pFile", "pFormat", "pFps", "pDuration", "pNotes", "pContext", "pOffset"];
  $(`${prefix}Run`).disabled = busy;
  $(`${prefix}Cancel`).disabled = !busy;
  for (const id of inputs) $(id).disabled = busy;
}

function stem(name) {
  return String(name || "clipscout")
    .replace(/\.transcript\.json$|\.json$|\.[^.]+$/i, "")
    .replace(/[^\w\-. ]+/g, "_") || "clipscout";
}

function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

refreshPlanSource();
