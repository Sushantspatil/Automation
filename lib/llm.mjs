// The "brain" for every agent: Gemini API via GEMINI_API_KEY (using Node's built-in fetch).
// ask()  -> text / structured JSON call (with Google Search grounding when WebSearch is requested)
// work() -> requires an agentic file-editing CLI (Claude Code) for ../tech-shorts video builds
import { cfg } from "./store.mjs";

const MODEL_MAP = {
  sonnet: "gemini-2.5-flash",
  haiku: "gemini-2.5-flash",
  opus: "gemini-3.5-flash",
};

function resolveModel(name) {
  const m = name || cfg().models?.text || "gemini-2.5-flash";
  return MODEL_MAP[m] || m;
}

function cleanSchema(s) {
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const k of ["type", "description", "enum", "required"]) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  if (s.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(s.properties)) out.properties[k] = cleanSchema(v);
  }
  if (s.items) out.items = cleanSchema(s.items);
  return out;
}

const FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callGemini({ prompt, system, schema, model, useSearch = false, attempt = 0 }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is missing in .env");

  const modelId = resolveModel(model);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(key)}`;

  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      ...(schema ? { responseMimeType: "application/json", responseSchema: cleanSchema(schema) } : {}),
    },
    ...(useSearch ? { tools: [{ google_search: {} }] } : {}),
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const data = await res.json();
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    if (useSearch && schema && /search|tool|json|schema/i.test(msg)) {
      return callGemini({ prompt, system, schema, model, useSearch: false, attempt });
    }
    if ((res.status === 429 || res.status === 503 || /high demand|overloaded|unavailable|quota/i.test(msg)) && attempt < 5) {
      await sleep(1500 * (attempt + 1));
      const nextModel = FALLBACK_MODELS[(attempt + 1) % FALLBACK_MODELS.length];
      const nextSearch = attempt >= 2 ? false : useSearch;
      return callGemini({ prompt, system, schema, model: nextModel, useSearch: nextSearch, attempt: attempt + 1 });
    }
    throw new Error(`Gemini error (${modelId}): ${msg}`);
  }

  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  if (!text) throw new Error(`Gemini returned empty response (${modelId})`);

  logUsage(data.usageMetadata, modelId);
  return schema ? JSON.parse(text) : text;
}

export async function ask(prompt, { schema, system = "You are a sharp short-form video strategist. Be concrete.", model, tools = "" } = {}) {
  const useSearch = typeof tools === "string" && /WebSearch/i.test(tools);
  return callGemini({ prompt, system, schema, model, useSearch });
}

export async function work() {
  throw new Error("work() (video build / frame check in ../tech-shorts) requires Claude Code CLI. Use 'node agent.mjs plan' for research, hooks, strategy, script, and fact-check.");
}

let spent = 0;
function logUsage(u, modelId) {
  if (!u) return;
  const inCost = ((u.promptTokenCount || 0) / 1e6) * 0.15;
  const outCost = ((u.candidatesTokenCount || 0) / 1e6) * 0.60;
  const c = inCost + outCost;
  spent += c;
  if (process.env.AGENT_DEBUG) console.log(`   [gemini:${modelId}] $${c.toFixed(4)} (run total $${spent.toFixed(4)})`);
}
export const costSoFar = () => spent;
