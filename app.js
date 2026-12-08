window.__clipscoutReady = true;

import {
  parseDuration, plan, planToMarkdown, planToCutSheet, planToEdl, planToFcpXml, planToMarkers,
  fmtClock, Cancelled, proposeVoiceRecipe, defaultVoiceRecipe, sanitizeRecipe, voiceInstructions, VOICE_RANGES,
} from "./core.js";
import { PROVIDERS } from "./llm.js";
import { transcribeFile } from "./transcribe.js";
import { uploadAudio, analyzeAudio, audioPlanToResult } from "./audio.js";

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
  voices: "clipscout.voices",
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
  vCancel: null,
  vBusy: false,
  vEditingId: null,
};

// ================= Pestañas =================
document.querySelectorAll(".tab").forEach((btn) =>
  btn.addEventListener("click", () => showTab(btn.dataset.tab))
);

function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("is-active", p.id === `tab-${name}`));
  if (name === "plan") { refreshPlanSource(); refreshVoiceSelect(); }
  if (name === "history") renderHistory();
  if (name === "voices") renderVoices();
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

$("pRunAudio").onclick = async () => {
  if (state.pBusy) return;
  const apiKey = (localStorage.getItem(K.apiKey) || "").trim();
  if (!apiKey) return say($("pStatus"), "Guarda primero la clave de Gemini en Ajustes.", true);
  const file = $("pAudioFile").files[0];
  if (!file) return say($("pStatus"), "Elige el m4a o mp3 del stream en el selector de audio.", true);

  let req;
  try {
    req = {
      format: $("pFormat").value,
      fps: Number($("pFps").value),
      targetSeconds: parseDuration($("pDuration").value),
      context: $("pContext").value.trim(),
      notes: $("pNotes").value.trim(),
      openWithHook: true,
    };
  } catch (e) {
    return say($("pStatus"), e.message, true);
  }

  const cancel = { cancelled: false };
  state.pCancel = cancel;
  state.pBusy = true;
  setBusy("p", true);
  setExportButtons(false);
  $("pOutput").value = "Procesando…";
  $("pMarkers").innerHTML = "";
  startPlanTicker("gemini");

  try {
    const uploaded = await uploadAudio({
      apiKey, file, cancel,
      onProgress: (f, m) => onPlanStep(f, m),
    });
    const plan = await analyzeAudio({
      apiKey,
      model: (localStorage.getItem(K.model) || DEFAULT_GEMINI).trim(),
      uploaded, req, cancel,
      onProgress: (f, m) => onPlanStep(f, m),
    });
    const result = audioPlanToResult(plan, req, file.name);
    state.lastResult = result;
    state.lastStem = `${stem(file.name)}.${req.format}-${Math.round(req.targetSeconds)}s.audio.plan`;
    rebuildOutputs();
    setExportButtons(true);
    saveToHistory(state.lastStem, state.lastMarkdown, state.lastCutSheet, state.lastEdl, state.lastXml);
    finishPlan(`Listo: ${result.cuts.length} cortes, gancho primero`);
  } catch (e) {
    $("pOutput").value = "";
    say($("pStatus"), isCancel(e) ? "Cancelado." : `Error: ${e.message || e}`, !isCancel(e));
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

// Regenera hoja, EDL, XML, marcadores y bloque de voz según el timecode y el perfil elegidos.
function rebuildOutputs() {
  if (!state.lastResult) return;
  const off = currentOffset();
  const r = state.lastResult;
  const stemName = stem(r.source);
  state.lastMarkdown = planToMarkdown(r, off) + voiceBlockForCurrent();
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

// ================= Voces (perfiles por cliente) =================
function readVoices() {
  try {
    return JSON.parse(localStorage.getItem(K.voices) || "[]");
  } catch {
    return [];
  }
}

function writeVoices(list) {
  localStorage.setItem(K.voices, JSON.stringify(list));
}

function newId() {
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const RECIPE_FIELDS = [
  ["highpass", "Paso alto (Hz)"], ["mudFreq", "Barro: frecuencia (Hz)"], ["mudGain", "Barro: ganancia (dB)"], ["mudQ", "Barro: Q"],
  ["harshFreq", "Dureza: frecuencia (Hz)"], ["harshGain", "Dureza: ganancia (dB)"], ["harshQ", "Dureza: Q"],
  ["presenceFreq", "Presencia: frecuencia (Hz)"], ["presenceGain", "Presencia: ganancia (dB)"], ["presenceQ", "Presencia: Q"],
  ["airFreq", "Aire: frecuencia (Hz)"], ["airGain", "Aire: ganancia (dB)"], ["lowpass", "Paso bajo (Hz)"],
  ["threshold", "Compresor: umbral (dB)"], ["ratio", "Compresor: proporción (x:1)"], ["attack", "Compresor: ataque (ms)"],
  ["release", "Compresor: relajación (ms)"], ["makeup", "Compresor: ganancia de salida (dB)"],
];

function renderVoices() {
  const list = readVoices();
  const box = $("voiceList");
  box.innerHTML = "";
  if (!list.length) box.textContent = "Todavía no hay perfiles. Crea uno con el botón de abajo.";
  list.forEach((v) => {
    const row = document.createElement("div");
    row.className = "history-row";
    const info = document.createElement("p");
    info.className = "hint";
    info.textContent = `${v.client}${v.recipe ? "" : " · sin receta"}${v.updated ? " · " + new Date(v.updated).toLocaleDateString("es") : ""}`;
    const actions = document.createElement("div");
    actions.className = "actions";
    const mk = (text, cls, fn) => { const b = document.createElement("button"); b.className = cls; b.textContent = text; b.onclick = fn; return b; };
    actions.append(
      mk("Editar", "secondary", () => openVoiceEditor(v)),
      mk("Proponer receta con IA", "secondary", () => proposeForVoice(v.id)),
      mk("Borrar", "danger", () => {
        writeVoices(readVoices().filter((x) => x.id !== v.id));
        renderVoices();
        refreshVoiceSelect();
      }),
    );
    row.append(info, actions);
    box.append(row);
  });
}

function openVoiceEditor(voice) {
  state.vEditingId = voice ? voice.id : null;
  $("voiceClient").value = voice ? voice.client : "";
  $("voiceContext").value = voice ? (voice.context || "") : "";
  const recipe = voice?.recipe || defaultVoiceRecipe();
  const grid = $("voiceFields");
  grid.innerHTML = "";
  for (const [key, label] of RECIPE_FIELDS) {
    const wrap = document.createElement("div");
    const lab = document.createElement("label");
    lab.className = "field";
    lab.textContent = label;
    lab.setAttribute("for", `vf_${key}`);
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = "any";
    inp.id = `vf_${key}`;
    inp.value = recipe[key];
    inp.min = VOICE_RANGES[key].min;
    inp.max = VOICE_RANGES[key].max;
    wrap.append(lab, inp);
    grid.append(wrap);
  }
  $("voiceEditor").hidden = false;
  say($("voiceStatus"), "");
}

function readRecipeFromForm() {
  const raw = {};
  for (const [key] of RECIPE_FIELDS) raw[key] = $(`vf_${key}`).value;
  return sanitizeRecipe(raw);
}

$("voiceNew").onclick = () => openVoiceEditor(null);
$("voiceCancelEdit").onclick = () => { $("voiceEditor").hidden = true; };

$("voiceSave").onclick = () => {
  const client = $("voiceClient").value.trim();
  if (!client) return say($("voiceStatus"), "Escribe el nombre del cliente o del canal.", true);
  const list = readVoices();
  const recipe = readRecipeFromForm();
  const context = $("voiceContext").value.trim();
  const now = new Date().toISOString();
  if (state.vEditingId) {
    const v = list.find((x) => x.id === state.vEditingId);
    if (v) Object.assign(v, { client, context, recipe, updated: now });
  } else {
    list.push({ id: newId(), client, context, recipe, updated: now });
  }
  writeVoices(list);
  $("voiceEditor").hidden = true;
  renderVoices();
  refreshVoiceSelect();
  say($("voiceStatus"), "Perfil guardado.");
};

async function proposeForVoice(id) {
  if (state.vBusy) return;
  const voice = readVoices().find((x) => x.id === id);
  if (!voice) return;
  const settings = analysisSettings();
  if (settings.provider === "gemini" && !settings.apiKey) {
    return say($("voiceStatus"), "Guarda primero la clave de Gemini en Ajustes.", true);
  }
  const transcript = currentTranscript();
  if (!transcript) return say($("voiceStatus"), "Necesitas una transcripción para proponer la receta.", true);

  const cancel = { cancelled: false };
  state.vCancel = cancel;
  state.vBusy = true;
  say($("voiceStatus"), "Pidiendo receta a la IA…");
  try {
    const sample = transcript.segments.slice(0, 120).map((s) => s.text).join(" ");
    const { recipe, rationale } = await proposeVoiceRecipe({
      contextText: voice.context || $("pContext").value.trim(),
      sampleText: sample,
      opts: { settings, cancel },
    });
    const list = readVoices();
    const v = list.find((x) => x.id === id);
    if (v) {
      v.recipe = recipe;
      v.updated = new Date().toISOString();
      v.rationale = rationale;
    }
    writeVoices(list);
    renderVoices();
    say($("voiceStatus"), `Receta propuesta para ${voice.client} (sin escuchar). ${rationale}`);
  } catch (e) {
    say($("voiceStatus"), isCancel(e) ? "Cancelado." : `Error: ${e.message || e}`, true);
  } finally {
    state.vBusy = false;
  }
}

function refreshVoiceSelect() {
  const sel = $("pVoice");
  if (!sel) return;
  const current = localStorage.getItem("clipscout.voiceSel") || "";
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "Sin perfil de voz";
  sel.append(none);
  for (const v of readVoices()) {
    const o = document.createElement("option");
    o.value = v.id;
    o.textContent = v.client;
    sel.append(o);
  }
  sel.value = current;
}

$("pVoice").addEventListener("change", () => {
  localStorage.setItem("clipscout.voiceSel", $("pVoice").value);
  rebuildOutputs();
});

function voiceBlockForCurrent() {
  const id = $("pVoice") ? $("pVoice").value : "";
  if (!id) return "";
  const v = readVoices().find((x) => x.id === id);
  if (!v) return "";
  return "\n\n" + voiceInstructions(v.recipe || defaultVoiceRecipe(), v.client);
}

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
    : ["pProvider", "pFile", "pAudioFile", "pFormat", "pFps", "pDuration", "pNotes", "pContext", "pOffset", "pVoice"];
  $(`${prefix}Run`).disabled = busy;
  if (prefix === "p") $("pRunAudio").disabled = busy;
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
refreshVoiceSelect();
