
import { parseDuration, plan, planToMarkdown, fmtClock, Cancelled } from "./core.js";

const $ = (id) => document.getElementById(id);
const KEY_APIKEY = "clipscout.apiKey";
const KEY_MODEL = "clipscout.model";

let transcript = null;
let transcriptName = "";
let lastMarkdown = "";
let lastStem = "clipscout";
let running = false;
let cancel = { cancelled: false };

// ---------- Ajustes ----------
$("apiKey").value = localStorage.getItem(KEY_APIKEY) || "";
$("model").value = localStorage.getItem(KEY_MODEL) || "gemini-2.5-flash";

$("saveSettingsBtn").onclick = () => {
  localStorage.setItem(KEY_APIKEY, $("apiKey").value.trim());
  localStorage.setItem(KEY_MODEL, $("model").value.trim() || "gemini-2.5-flash");
  setStatus("Ajustes guardados en este iPad.");
};

// ---------- Transcripción ----------
$("fileInput").addEventListener("change", async () => {
  const file = $("fileInput").files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.segments) || !data.segments.length) {
      throw new Error("No parece una transcripción de ClipScout.");
    }
    transcript = data;
    transcriptName = file.name;
    const fps = data.fps ? `${data.fps} fps` : "fps desconocidos";
    $("fileInfo").textContent =
      `${file.name} · ${data.segments.length} segmentos · ${fmtClock(data.duration)} · ${fps}`;
    setStatus("Transcripción cargada.");
  } catch (e) {
    transcript = null;
    $("fileInfo").textContent = "Archivo no válido.";
    setStatus(`Error: ${e.message}`);
  }
});

// ---------- Generar ----------
$("runBtn").onclick = async () => {
  if (running) return;
  let req;
  try {
    if (!transcript) throw new Error("Elige primero un archivo de transcripción.");
    const apiKey = (localStorage.getItem(KEY_APIKEY) || "").trim();
    if (!apiKey) throw new Error("Guarda tu clave de Gemini en Ajustes.");
    req = {
      format: $("format").value,
      targetSeconds: parseDuration($("duration").value),
      tolerance: 0.1,
      notes: $("notes").value.trim(),
    };
    var settings = {
      apiKey,
      model: localStorage.getItem(KEY_MODEL) || "gemini-2.5-flash",
      minInterval: 6,
      maxRetries: 4,
      mapWindowMinutes: 15,
    };
  } catch (e) {
    alert(e.message);
    return;
  }

  running = true;
  cancel = { cancelled: false };
  setButtons(true);
  $("output").value = "Procesando…";
  $("copyBtn").disabled = true;
  $("downloadBtn").disabled = true;

  try {
    const result = await plan(transcript, req, {
      settings,
      cancel,
      onProgress: (done, total, msg) => {
        $("progress").value = total ? done / total : 0;
        setStatus(`${Math.round((total ? done / total : 0) * 100)} %  ${msg}`);
      },
    });
    lastMarkdown = planToMarkdown(result);
    lastStem = transcriptName.replace(/\.transcript\.json$|\.json$/i, "").replace(/[^\w\-. ]+/g, "_") || "clipscout";
    lastStem = `${lastStem}.${req.format}-${Math.round(req.targetSeconds)}s.plan`;
    $("output").value = lastMarkdown;
    $("progress").value = 1;
    setStatus(`Listo: ${result.cuts.length} cortes · ${Math.round(result.totalSeconds)} s estimados.`);
    $("copyBtn").disabled = false;
    $("downloadBtn").disabled = false;
  } catch (e) {
    if (e instanceof Cancelled) {
      $("output").value = "Proceso cancelado.";
      setStatus("Cancelado.");
    } else {
      $("output").value = "";
      setStatus("Error.");
      alert(e.message);
    }
    $("progress").value = 0;
  } finally {
    running = false;
    setButtons(false);
  }
};

$("cancelBtn").onclick = () => {
  cancel.cancelled = true;
  $("cancelBtn").disabled = true;
  setStatus("Cancelando…");
};

// ---------- Salida ----------
$("copyBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(lastMarkdown);
    setStatus("Hoja de ruta copiada al portapapeles.");
  } catch {
    $("output").select();
    document.execCommand("copy");
    setStatus("Copiada (si no pegas bien, mantén pulsado el texto y elige Copiar).");
  }
};

$("downloadBtn").onclick = () => {
  const blob = new Blob([lastMarkdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = lastStem.endsWith(".md") ? lastStem : `${lastStem}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

// ---------- Helpers ----------
function setButtons(isRunning) {
  $("runBtn").disabled = isRunning;
  $("cancelBtn").disabled = !isRunning;
  for (const id of ["fileInput", "format", "duration", "notes"]) $(id).disabled = isRunning;
}

function setStatus(text) {
  $("status").textContent = text;
}
