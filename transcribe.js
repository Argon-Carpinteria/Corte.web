// Transcripción con Gemini desde el navegador: subida a la File API y generateContent.
// Devuelve un objeto con la misma forma que espera core.js.

const API = "https://generativelanguage.googleapis.com";
const MAX_BYTES = 2 * 1024 ** 3;
const KEY_JOB = "clipscout.uploadJob";
const MIME = {
  m4a: "audio/mp4", mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg",
  wav: "audio/wav", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg", webm: "video/webm",
};

export class CancelledError extends Error {
  constructor() {
    super("Cancelado");
    this.name = "CancelledError";
  }
}

export async function transcribeFile({ apiKey, model, file, lang, onProgress = () => {}, cancel }) {
  if (file.size > MAX_BYTES) {
    throw new Error("El archivo supera 2 GB. Exporta un audio m4a o mp3 más ligero.");
  }
  const fileRef = await ensureUploaded({ apiKey, file, onProgress, cancel });
  checkCancel(cancel);
  onProgress(0.6, "Transcribiendo… puede tardar varios minutos");
  const raw = await generate({ apiKey, model, fileRef, lang, cancel });
  onProgress(0.95, "Validando resultado…");
  return toTranscript(raw, file.name, model);
}

// ---------- Subida reanudable ----------
async function ensureUploaded({ apiKey, file, onProgress, cancel }) {
  const saved = readJob();
  if (saved && saved.name === file.name && saved.size === file.size && Date.now() - saved.at < 46 * 3600e3) {
    try {
      const info = await getFile(apiKey, saved.fileName);
      if (info.state === "ACTIVE") {
        onProgress(0.5, "Reutilizando archivo ya subido");
        return info;
      }
    } catch {
      // Caducado o borrado: se vuelve a subir.
    }
  }

  onProgress(0.05, "Subiendo archivo a Gemini…");
  const mime = mimeFor(file);
  const startResp = await fetch(`${API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(file.size),
      "X-Goog-Upload-Header-Content-Type": mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: file.name } }),
  });
  if (!startResp.ok) throw new Error(await httpMessage(startResp, "No se pudo iniciar la subida"));

  const uploadUrl = startResp.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("Gemini no devolvió la URL de subida. Probablemente el navegador bloquea la respuesta (CORS).");
  }
  checkCancel(cancel);

  const upResp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: file,
  });
  if (!upResp.ok) throw new Error(await httpMessage(upResp, "Falló la subida del archivo"));
  const { file: uploaded } = await upResp.json();

  let info = uploaded;
  for (let i = 0; info.state === "PROCESSING" && i < 120; i++) {
    onProgress(0.1, "Gemini está procesando el archivo…");
    await sleep(3000, cancel);
    info = await getFile(apiKey, info.name);
  }
  if (info.state !== "ACTIVE") throw new Error(`El archivo no quedó listo (estado: ${info.state}).`);

  localStorage.setItem(KEY_JOB, JSON.stringify({
    name: file.name, size: file.size, at: Date.now(), fileName: info.name,
  }));
  return info;
}

async function getFile(apiKey, name) {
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
- "end" siempre es mayor que "start" y los segmentos van en orden cronológico, sin solaparse.
- "language" es "es" o "en" según el idioma de la frase.
- Escribe el texto tal como se dice, sin resumir ni omitir frases.
- Ignora música de fondo y no inventes texto donde no hay voz.
${langHint}
Responde SOLO con el JSON pedido.`;
}

async function generate({ apiKey, model, fileRef, lang, cancel }) {
  const url = `${API}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    contents: [{
      role: "user",
      parts: [
        { fileData: { mimeType: fileRef.mimeType, fileUri: fileRef.uri } },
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
    checkCancel(cancel);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      });
      if (r.ok) {
        const data = await r.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error("Respuesta vacía de Gemini (puede haber sido bloqueada por filtros).");
        return parseJson(text);
      }
      if ([429, 500, 503].includes(r.status) && attempt < 3) {
        await sleep(8000 * attempt, cancel);
        continue;
      }
      throw new Error(await httpMessage(r, "Gemini no pudo transcribir"));
    } catch (e) {
      if (e.name === "CancelledError") throw e;
      lastErr = e;
      if (attempt === 3) break;
      await sleep(4000 * attempt, cancel);
    }
  }
  throw lastErr ?? new Error("Gemini no pudo transcribir.");
}

function parseJson(text) {
  const cleaned = String(text).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`La respuesta de Gemini no es JSON válido: ${e.message}`);
  }
}

// ---------- Formato para core.js ----------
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
    const text = String(s?.text ?? "").trim();
    let start = toSeconds(s?.start);
    let end = toSeconds(s?.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    start = Math.max(start, lastEnd);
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
function checkCancel(cancel) {
  if (cancel?.cancelled) throw new CancelledError();
}

function sleep(ms, cancel) {
  return new Promise((resolve, reject) => {
    const end = Date.now() + ms;
    const tick = () => {
      if (cancel?.cancelled) return reject(new CancelledError());
      const left = end - Date.now();
      if (left <= 0) return resolve();
      setTimeout(tick, Math.min(250, left));
    };
    tick();
  });
}

function mimeFor(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  return MIME[ext] || file.type || "application/octet-stream";
}

function readJob() {
  try {
    return JSON.parse(localStorage.getItem(KEY_JOB) || "null");
  } catch {
    return null;
  }
}

async function httpMessage(resp, prefix) {
  let detail = "";
  try { detail = (await resp.text()).slice(0, 200); } catch { /* sin cuerpo */ }
  const hint = resp.status === 429 ? " Límite gratuito alcanzado; espera unos minutos."
    : [400, 401, 403].includes(resp.status) ? " Revisa la clave en Ajustes." : "";
  return `${prefix} (${resp.status}).${hint} ${detail}`.trim();
}

const round3 = (x) => Math.round(x * 1000) / 1000;
