// Cliente de IA: Gemini (directo) y z.ai (vía proxy en Cloudflare Workers).
// Timeout por petición y reintentos con espera creciente.

export class LLMError extends Error {}
export class LLMBadOutput extends LLMError {}
export class Cancelled extends Error {
  constructor() { super("Cancelado"); this.name = "CancelledError"; }
}

export const PROVIDERS = {
  gemini: { label: "Gemini", defaultModel: "gemini-2.5-flash" },
  zai: { label: "z.ai (GLM)", defaultModel: "glm-5.4" },
};

// URL de tu Worker de Cloudflare (termina en /).
const ZAI_PROXY_URL = "https://clipscout-zai.anybodyscary.workers.dev/";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 180000;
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
      url: ZAI_PROXY_URL,
      headers: {
        "Content-Type": "application/json",
        "X-Proxy-Token": (localStorage.getItem("clipscout.proxyToken") || "").trim(),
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

// Fetch con timeout y cancelación.
async function fetchWithTimeout(url, init, cancel) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  const poll = setInterval(() => {
    if (cancel?.cancelled) ctrl.abort();
  }, 250);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (cancel?.cancelled) throw new Cancelled();
    if (e.name === "AbortError") {
      throw new LLMError(`La petición tardó más de ${REQUEST_TIMEOUT_MS / 1000} s y se canceló.`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

// settings: { provider, apiKey, model, minInterval (s), maxRetries }
export async function generateJson({ settings, system, prompt, cancel }) {
  const provider = settings.provider in PROVIDERS ? settings.provider : "gemini";
  const name = PROVIDERS[provider].label;
  if (provider === "gemini" && !settings.apiKey) {
    throw new LLMError(`Falta la clave de ${name}. Añádela en Ajustes.`);
  }

  const model = settings.model || PROVIDERS[provider].defaultModel;
  const req = buildRequest(provider, settings.apiKey, model, system, prompt);
  const attempts = settings.maxRetries + 1;
  const gap = settings.minInterval;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const wait = (lastCall[provider] || 0) + gap * 1000 - Date.now();
    if (wait > 0) await sleep(wait, cancel);
    lastCall[provider] = Date.now();
    const backoff = Math.min(90, 8 * 2 ** (attempt - 1)) + Math.random() * 2;

    let resp;
    try {
      resp = await fetchWithTimeout(
        req.url,
        { method: "POST", headers: req.headers, body: JSON.stringify(req.body) },
        cancel
      );
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      if (e instanceof LLMError && attempt < attempts) { await sleep(backoff * 1000, cancel); continue; }
      if (e instanceof LLMError) throw e;
      if (attempt < attempts) { await sleep(backoff * 1000, cancel); continue; }
      throw new LLMError(`Sin conexión con ${name} (red o bloqueo CORS del navegador): ${e.message}`);
    }

    if (resp.ok) {
      const data = await resp.json();
      const text = extractText(provider, data);
      if (!text) throw new LLMBadOutput(`Respuesta vacía de ${name} (puede haber sido bloqueada por filtros).`);
      return parseJsonText(text);
    }

    if (RETRYABLE.has(resp.status) && attempt < attempts) {
      // Los 503 de Gemini suelen ser de alta demanda: espera más antes de reintentar.
      const extra = resp.status === 503 ? 30 : 0;
      await sleep((backoff + extra) * 1000, cancel);
      continue;
    }
    if (resp.status === 429) throw new LLMError(`Límite de ${name} alcanzado. Espera unos minutos.`);
    if ([400, 401, 403].includes(resp.status)) {
      throw new LLMError(`${name} rechazó la petición (${resp.status}). ${await errorDetail(resp)}`);
    }
    if (resp.status === 404) throw new LLMError(`Modelo no encontrado en ${name}: "${model}".`);
    throw new LLMError(`Error ${resp.status} de ${name}: ${await errorDetail(resp)}`);
  }
  throw new LLMError("Se agotaron los reintentos.");
}
