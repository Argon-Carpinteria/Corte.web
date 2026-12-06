// Transcripción con Gemini (File API + generateContent) desde Safari.
// Salida: objeto con la misma forma que espera core.js (segments, duration, fps, source).

const $ = (id) => document.getElementById(id);
const API = "https://generativelanguage.googleapis.com";
const KEY_APIKEY = "clipscout.apiKey";
const KEY_MODEL = "clipscout.model";
const KEY_JOB = "clipscout.job"; // progreso reanudable
const MAX_BYTES = 2 * 1024 * 1024 * 1024; // límite de la File API

let file = null;
let result = null;
let cancelled = false;
let running = false;

// ---------- Ajustes ----------
$("apiKey").value = localStorage.getItem(KEY_APIKEY) || "";
$("model").value = localStorage.getItem(KEY_MODEL) || "gemini-2.5-flash";

$("saveBtn").onclick = () => {
  localStorage.setItem(KEY_APIKEY, $("apiKey").value.trim());
  localStorage.setItem(KEY_MODEL, $("model").value.trim() || "gemini-2.5-flash");
  setStatus("Ajustes guardados en este iPad.");
};

// ---------- Archivo ----------
$("fileInput").addEventListener("change", () => {
  file = $("fileInput").files[0] || null;
  result = null;
  $("downloadBtn").disabled = true;
  if (!file) return;
  if (file.size > MAX_BYTES) {
    file = null;
    $("fileInput").value = "";
    setStatus("El archivo supera 2 GB. Exporta un audio m4a o mp3 más ligero.");
    return;
  }
  const mb = (file.size / 1048576).toFixed(0);
  $("fileInfo").textContent = `${file.name} · ${mb} MB`;
  setStatus("Archivo listo para transcribir.");
});

// ---------- Ejecutar ----------
$("runBtn").onclick = async () => {
  if (running) return;
  const apiKey = (localStorage.getItem(KEY_APIKEY) || "").trim();
  if (!apiKey) return alert("Guarda tu clave de Gemini en Ajustes.");
  if (!file) return alert("Elige primero un archivo de audio o video.");

  running = true;
  cancelled = false;
  setBusy(true);
  try {
    const model = localStorage.getItem(KEY_MODEL) || "gemini-2.5-flash";
    const fileRef = await getOrUploadFile(apiKey, file);
    setProgress(0.6, "Transcribiendo… (puede tardar varios minutos)");
    const raw = await generateTranscript({ apiKey, model, fileRef, lang: $("lang").value });
    setProgress(0.95, "Validando resultado…");
    result = toTranscript(raw, file.name, model);
    localStorage.removeItem(KEY_JOB);
    setProgress(1, `Listo: ${result.segments.length} segmentos · ${fmt(result.duration)}`);
    $("downloadBtn").disabled = false;
  } catch (e) {
    if (e.name === "CancelledError") setStatus("Cancelado. El archivo subido se conserva para reintentar.");
    else {
      setStatus(`Error: ${e.message}`);
      alert(e.message);
    }
  } finally {
    running = false;
    setBusy(false);
  }
};

$("cancelBtn").onclick = () => {
  cancelled = true;
  $("cancelBtn").disabled = true;
  setStatus("Cancelando…");
};

// ---------- Descarga ----------
$("downloadBtn").onclick = () => {
  if (!result) return;
  const stem = file.name.replace(/\.[^.]+$/, "").replace(/[^\w\-. ]+/g, "_") || "video";
  const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${stem}.transcript.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

// ---------- Subida reanudable a la File API ----------
async function getOrUploadFile(apiKey, f) {
  // Si ya subimos este mismo archivo hace poco, lo reutilizamos (la File API conserva 48 h).
  const saved = JSON.parse(localStorage.getItem(KEY_JOB) || "null");
  if (saved && saved.name === f.name && saved.size === f.size && Date.now() - saved.at < 47 * 3600e3) {
    try {
      const info = await apiGet(apiKey, saved.fileName);
      if (info.state === "ACTIVE") {
        setProgress(0.5, "Reutilizando archivo ya subido");
        return info;
      }
    } catch { /* caducado o borrado: se sube de nuevo */ }
  }

  setProgress(0.02, "Subiendo archivo a Gemini…");
  const startResp = await fetch(`${API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(f.size),
      "X-Goog-Upload-Header-Content-Type": f.type || "application/octet-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: f.name } }),
  });
  if (!startResp.ok) throw new Error(await httpMessage(startResp, "No se pudo iniciar la subida"));
  const uploadUrl = startResp.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("Gemini no devolvió la URL de subida. Si ves un error de CORS, avísame: habrá que usar un proxy.");
  }

  const upResp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(f.size),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: f,
  });
  if (!upResp.ok) throw new Error(await httpMessage(upResp, "Falló la subida del archivo"));
  const { file: uploaded } = await upResp.json();

  // Esperar a que Gemini procese el archivo (audio/video pasan por PROCESSING).
  let info = uploaded;
  for (let i = 0; info.state === "PROCESSING" && i < 120; i++) {
    await sleep(3000);
    checkCancel();
    info = await apiGet(apiKey, info.name);
  }
  if (info.state !== "ACTIVE") throw new Error(`El archivo no quedó listo (estado: ${info.state}).`);

  localStorage.setItem(KEY_JOB, JSON.stringify({
    name: f.name, size: f.size, at: Date.now(), fileName: info.name,
  }));
  return info;
}

async function apiGet(apiKey, name) {
  const r = await fetch(`${API}/v1beta/${name}`, { headers: { "x-goog-api-key": apiKey } });
  if (!r.ok) throw new Error(await httpMessage(r, "No se pudo consultar el archivo"));
  return r.json();
}

// ---------- Transcripción ----------
const SCHEMA = {
  type: "OBJECT",
  properties: {
    segments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          start: { type: "STRING" },
          end: { type: "STRING" },
          text: { type: "STRING" },
          language: { type: "STRING" },
        },
        required: ["start", "end", "text"],
      },
    },
  },
  required: ["segments"],
};

function transcriptPrompt(lang) {
  const langHint = lang === "auto"
    ? "El audio puede mezclar español e inglés: transcribe cada frase en su idioma original, sin traducir."
    : `El idioma principal es ${lang === "es" ? "español" : "inglés"}. No traduzcas nada.`;
  return `Transcribe este audio con marcas de tiempo.
Reglas:
- Devuelve segmentos de 2 a 12 segundos, cortados en pausas naturales.
- "start" y "end" son el tiempo desde el INICIO DEL ARCHIVO, en formato HH:MM:SS.mmm (ej. 00:12:05.250).
- "end" siempre es mayor que "start" y los segmentos van en orden cronológico sin solaparse.
- "language" es "es" o "en" según el idioma de la frase.
- Escribe el texto tal como se dice, sin resumir ni omitir frases.
- Ignora música de fondo y no inventes texto donde no hay voz.
${langHint}
Responde SOLO con el JSON pedido.`;
}

async function generateTranscript({ apiKey, model, fileRef, lang }) {
  const url = `${API}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    contents: [{
      role: "user",
      parts: [
        { file_data: { mime_type: fileRef.mimeType, file_uri: fileRef.uri } },
        { text: transcriptPrompt(lang) },
      ],
    }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: SCHEMA,
      temperature: 0.1,
      maxOutputTokens: 65536,
    },
  };

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    checkCancel();
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      });
      if (r.ok) {
        const data = await r.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error("Respuesta vacía de Gemini (puede haber sido bloqueada).");
        return JSON.parse(text);
      }
      if ([429, 500, 503].includes(r.status) && attempt < 3) {
        await sleep(8000 * attempt);
        continue;
      }
      throw new Error(await httpMessage(r, "Gemini no pudo transcribir"));
    } catch (e) {
      lastErr = e;
      if (e.name === "CancelledError" || attempt === 3) break;
      await sleep(4000 * attempt);
    }
  }
  throw lastErr;
}

// ---------- Conversión al formato de la web de planificación ----------
function toSeconds(text) {
  const m = String(text ?? "").trim().match(/^(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)$/);
  if (!m) return NaN;
  const h = m[1] ? Number(m[1]) : 0;
  return h * 3600 + Number(m[2]) * 60 + Number(m[3].replace(",", "."));
}

function toTranscript(raw, sourceName, model) {
  const items = Array.isArray(raw?.segments) ? raw.segments : [];
  const segments = [];
  let lastEnd = 0;
  for (const s of items) {
    let start = toSeconds(s.start);
    let end = toSeconds(s.end);
    const text = String(s.text ?? "").trim();
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    start = Math.max(start, lastEnd); // corrige solapes leves
    if (end <= start) end = start + 0.5;
    segments.push({
      id: segments.length,
      start: round3(start),
      end: round3(end),
      text,
      language: s.language === "en" ? "en" : "es",
      words: [],
    });
    lastEnd = end;
  }
  if (!segments.length) throw new Error("Gemini no devolvió segmentos con tiempos válidos.");
  return {
    source: sourceName,
    duration: segments[segments.length - 1].end,
    model: `gemini:${model}`,
    fps: null,
    segments,
  };
}

// ---------- Utilidades ----------
class CancelledError extends Error {
  constructor() { super("Cancelado"); this.name = "CancelledError"; }
}
function checkCancel() { if (cancelled) throw new CancelledError(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
const round3 = (x) => Math.round(x * 1000) / 1000;
function fmt(t) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  return `${h ? h + ":" : ""}${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
async function httpMessage(resp, prefix) {
  let detail = "";
  try { detail = (await resp.text()).slice(0, 200); } catch { /* sin cuerpo */ }
  const hint = resp.status === 429 ? " Límite gratuito alcanzado; espera unos minutos."
    : [400, 401, 403].includes(resp.status) ? " Revisa la clave en Ajustes." : "";
  return `${prefix} (${resp.status}).${hint} ${detail}`;
}
function setProgress(frac, msg) {
  $("progress").value = frac;
  setStatus(`${Math.round(frac * 100)} %  ${msg}`);
}
function setStatus(text) { $("status").textContent = text; }
function setBusy(busy) {
  $("runBtn").disabled = busy;
  $("cancelBtn").disabled = !busy;
  for (const id of ["fileInput", "apiKey", "model", "lang", "saveBtn"]) $(id).disabled = busy;
}
