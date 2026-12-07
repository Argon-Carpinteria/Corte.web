// Cliente de IA con dos proveedores: Gemini (Google) y z.ai (GLM).
// Ambos reciben (system, prompt) y devuelven un objeto JSON.

export class LLMError extends Error {}
export class LLMBadOutput extends LLMError {}
export class Cancelled extends Error {
  constructor() { super("Cancelado"); this.name = "CancelledError"; }
}

export const PROVIDERS = {
  gemini: { label: "Gemini", defaultModel: "gemini-2.5-flash" },
  zai: { label: "z.ai (GLM)", defaultModel: "glm-5.4" },
};

const ZAI_URL = "https://clipscout-zai.anybodyscary.workers.dev/"
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const lastCall = {};

export function parseJsonText(text) {
  const cleaned = String(text).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let data;
  try {
    data = JSON.parse(cleaned);
  } catch (e) {
    throw new LLMBadOutput(`La respuesta no es JSON válido: ${e.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new LLMBadOutput("La respuesta JSON debe ser un objeto.");
  }
  return data;
}

function sleep(ms, cancel) {
  return new Promise((resolve, reject) => {
    const end = Date.now() + ms;
    const tick = () => {
      if (cancel?.cancelled) return reject(new Cancelled());
      const left = end - Date.now();
      if (left <= 0) return resolve();
      setTimeout(tick, Math.min(250, left));
    };
    tick();
  });
}

function buildRequest(provider, apiKey, model, system, prompt) {
   if (provider === "zai") {
    return {
      url: ZAI_URL,
      headers: {
        "Content-Type": "application/json",
        "X-Proxy-Token": settings_proxyToken(),
      },
      body: {
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        temperature: 0.3,
        stream: false,
      },
    };
  }
  return {
    url: `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`,
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
    },
  };
}

function extractText(provider, data) {
  if (provider === "zai") return data?.choices?.[0]?.message?.content;
  return data?.candidates?.[0]?.content?.parts?.[0]?.text;
}

async function errorDetail(resp) {
  try {
    const raw = await resp.text();
    try {
      const j = JSON.parse(raw);
      return j?.error?.message || j?.message || raw.slice(0, 200);
    } catch {
      return raw.slice(0, 200);
    }
  } catch {
    return "";
  }
}

// settings: { provider, apiKey, model, minInterval (s), maxRetries }
export async function generateJson({ settings, system, prompt, cancel }) {
  const provider = settings.provider in PROVIDERS ? settings.provider : "gemini";
  const name = PROVIDERS[provider].label;
  if (!settings.apiKey) throw new LLMError(`Falta la clave de ${name}. Añádela en Ajustes.`);

  const model = settings.model || PROVIDERS[provider].defaultModel;
  const req = buildRequest(provider, settings.apiKey, model, system, prompt);
  const attempts = settings.maxRetries + 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const wait = (lastCall[provider] || 0) + settings.minInterval * 1000 - Date.now();
    if (wait > 0) await sleep(wait, cancel);
    lastCall[provider] = Date.now();
    const backoff = Math.min(90, 8 * 2 ** (attempt - 1)) + Math.random() * 2;

    let resp;
    try {
      resp = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body) });
    } catch (e) {
      if (attempt < attempts) { await sleep(backoff * 1000, cancel); continue; }
      throw new LLMError(
        `Sin conexión con ${name} (red o bloqueo CORS del navegador): ${e.message}`
      );
    }

    if (resp.ok) {
      const data = await resp.json();
      const text = extractText(provider, data);
      if (!text) throw new LLMBadOutput(`Respuesta vacía de ${name} (puede haber sido bloqueada por filtros).`);
      return parseJsonText(text);
    }

    if (RETRYABLE.has(resp.status) && attempt < attempts) {
      await sleep(backoff * 1000, cancel);
      continue;
    }
    if (resp.status === 429) throw new LLMError(`Límite de ${name} alcanzado. Espera unos minutos.`);
    if ([400, 401, 403].includes(resp.status)) {
      throw new LLMError(`${name} rechazó la petición (${resp.status}). Revisa la clave y el modelo en Ajustes. ${await errorDetail(resp)}`);
    }
    if (resp.status === 404) throw new LLMError(`Modelo no encontrado en ${name}: "${model}".`);
    throw new LLMError(`Error ${resp.status} de ${name}: ${await errorDetail(resp)}`);
  }
  throw new LLMError("Se agotaron los reintentos.");
}
function settings_proxyToken() {
  return (localStorage.getItem("clipscout.proxyToken") || "").trim();
}
