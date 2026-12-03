/**
 * Talking to an inference service (the FastAPI ONNX server or anything that speaks
 * contract "bi-ede-inference/2"). A Target says which service, which profile and
 * which credentials to use; it comes from the model registry or the Worker env.
 */
import { ApiError } from "./errors";
import { CONTRACT_V2, normalizeInference, type NormalizedInference } from "./contract";
import { ENVIRONMENT_MODEL_ID, STUDY_CLASS_ORDER, type RegistryModel } from "./registry";

export type Target = {
  /** Registry id, or "environment-default" when the Worker env is used directly. */
  modelId: string;
  entry: RegistryModel | null;
  source: "registry" | "environment";
  predictUrl: string;
  token?: string;
  /** Hugging Face read token for a PRIVATE Space (sent as Authorization: Bearer). */
  hfToken?: string;
  profile: string | null;
  /** Optional explicit URLs (environment overrides). */
  modelInfoUrl?: string;
  explainUrl?: string;
};

export interface InferenceEnv {
  AI_INFERENCE_URL?: string;
  AI_INFERENCE_TOKEN?: string;
  AI_HF_TOKEN?: string;
  AI_PROFILE?: string;
  AI_MODEL_INFO_URL?: string;
  AI_EXPLAIN_URL?: string;
  AI_TIMEOUT_MS?: string;
}

function validUrl(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") return trimmed;
  } catch { /* reported below */ }
  console.error(`${name} is not a valid http(s) URL — check the Worker secret/.dev.vars value`);
  return undefined;
}

export function environmentTarget(env: InferenceEnv): Target | null {
  const predictUrl = validUrl(env.AI_INFERENCE_URL, "AI_INFERENCE_URL");
  if (!predictUrl) return null;
  return {
    modelId: ENVIRONMENT_MODEL_ID,
    entry: null,
    source: "environment",
    predictUrl,
    token: env.AI_INFERENCE_TOKEN?.trim() || undefined,
    hfToken: env.AI_HF_TOKEN || undefined,
    profile: env.AI_PROFILE || null,
    modelInfoUrl: validUrl(env.AI_MODEL_INFO_URL, "AI_MODEL_INFO_URL"),
    explainUrl: validUrl(env.AI_EXPLAIN_URL, "AI_EXPLAIN_URL")
  };
}

export function serviceUrl(target: Target, path: "predict" | "explain" | "model-info" | "health"): string {
  if (path === "predict") return target.predictUrl;
  if (path === "explain" && target.explainUrl) return target.explainUrl;
  if (path === "model-info" && target.modelInfoUrl) return target.modelInfoUrl;
  const base = target.predictUrl.replace(/\/predict\/?$/, "");
  return `${base}/${path}`;
}

export function inferenceHeaders(target: Target, json = true): Record<string, string> {
  const headers: Record<string, string> = json ? { "Content-Type": "application/json" } : {};
  if (target.token) headers["X-Inference-Token"] = target.token;
  // A private Hugging Face Space needs the HF token in Authorization; otherwise the
  // inference token goes there too, for services built before X-Inference-Token existed.
  if (target.hfToken) headers.Authorization = `Bearer ${target.hfToken}`;
  else if (target.token) headers.Authorization = `Bearer ${target.token}`;
  return headers;
}

export function timeoutMs(env: InferenceEnv) {
  return Math.min(Math.max(Number(env.AI_TIMEOUT_MS) || 60_000, 5_000), 120_000);
}

export async function predict(target: Target, imageBase64: string, mimeType: string, env: InferenceEnv, classOrder: string[]): Promise<NormalizedInference> {
  const response = await fetch(serviceUrl(target, "predict"), {
    method: "POST",
    headers: inferenceHeaders(target),
    body: JSON.stringify({ imageBase64, mimeType, ...(target.profile ? { profile: target.profile } : {}) }),
    signal: AbortSignal.timeout(timeoutMs(env))
  });
  if (!response.ok) {
    console.error("Inference service error", target.modelId, response.status);
    throw new ApiError(502, "INFERENCE_FAILED", "The AI model service could not complete this analysis. Try again later.");
  }
  let raw: unknown;
  try { raw = await response.json(); }
  catch { throw new ApiError(502, "INVALID_INFERENCE_RESPONSE", "The AI model service returned invalid JSON."); }
  const result = normalizeInference(raw, classOrder);
  checkProfile(target, result);
  return result;
}

/** A registered profile must be honoured; an old service that ignores profiles is caught here. */
export function checkProfile(target: Target, result: NormalizedInference) {
  if (!target.profile || result.contractVersion !== CONTRACT_V2) return;
  if (result.model?.profile !== target.profile) {
    throw new ApiError(502, "MODEL_PROFILE_MISMATCH", `The model service answered with profile "${result.model?.profile ?? "none"}" instead of "${target.profile}". Check the registered profile or update the inference service.`);
  }
}

export async function explain(target: Target, imageBase64: string, mimeType: string, targetClass: string | undefined, env: InferenceEnv) {
  const response = await fetch(serviceUrl(target, "explain"), {
    method: "POST",
    headers: inferenceHeaders(target),
    body: JSON.stringify({ imageBase64, mimeType, targetClass, ...(target.profile ? { profile: target.profile } : {}) }),
    signal: AbortSignal.timeout(timeoutMs(env) + 30_000)
  });
  if (!response.ok) {
    console.error("Explain service error", target.modelId, response.status);
    throw new ApiError(502, "EXPLAIN_FAILED", "The model service could not create the explanation map.");
  }
  try { return await response.json() as unknown; }
  catch { throw new ApiError(502, "INVALID_INFERENCE_RESPONSE", "The model service returned invalid JSON."); }
}

/** Public, non-sensitive model-card metadata from the inference service. */
export function sanitizeModelInfo(info: Record<string, unknown>) {
  const pick = (v: unknown, max = 160) => typeof v === "string" ? v.slice(0, max) : undefined;
  const members = Array.isArray(info.members) ? info.members.slice(0, 9).map(m => {
    const member = (m || {}) as Record<string, unknown>;
    return { name: pick(member.name, 60), sha256: pick(member.sha256, 64) };
  }) : [];
  const fusion = (info.fusion || {}) as Record<string, unknown>;
  const weightsRaw = (fusion.weights || {}) as Record<string, unknown>;
  const weights = Object.fromEntries(Object.entries(weightsRaw).slice(0, 9)
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v)).map(([k, v]) => [k.slice(0, 60), v as number]));
  const pre = (info.preprocessing || {}) as Record<string, unknown>;
  const profiles = Array.isArray(info.profiles) ? info.profiles.slice(0, 20).map(p => {
    const prof = (p || {}) as Record<string, unknown>;
    return { id: pick(prof.id, 40), label: pick(prof.label, 120), members: Array.isArray(prof.members) ? prof.members.slice(0, 9).map(n => pick(n, 60)) : [] };
  }) : [];
  return {
    bundleId: pick(info.bundleId),
    dummy: info.dummy === true,
    profile: pick(info.profile, 40),
    profileLabel: pick(info.profileLabel, 120),
    defaultProfile: pick(info.defaultProfile, 40),
    profiles,
    regime: pick(info.regime, 20),
    checkpointPolicy: pick(info.checkpointPolicy, 40),
    seed: Number.isInteger(info.seed) ? info.seed as number : undefined,
    classOrder: Array.isArray(info.classOrder) ? info.classOrder.slice(0, 10).map(c => pick(c, 40)) : [],
    fusionMethod: pick(fusion.method, 60),
    fusionWeights: weights,
    inputSize: Number.isInteger(pre.inputSize) ? pre.inputSize as number : undefined,
    resizeMode: pick(pre.resizeMode, 30),
    padRGB: Array.isArray(pre.padRGB) ? pre.padRGB.slice(0, 3).filter(v => Number.isInteger(v)) as number[] : undefined,
    manifestSha256: pick(info.manifestSha256, 64),
    freezeRecordSha256: pick(info.freezeRecordSha256, 64),
    createdAt: pick(info.createdAt, 40),
    members
  };
}
export type LiveInfo = ReturnType<typeof sanitizeModelInfo>;

const liveCache = new Map<string, { body: { reachable: boolean; info?: LiveInfo }; expiresAt: number }>();

export async function fetchLiveInfo(target: Target, useCache = true): Promise<{ reachable: boolean; info?: LiveInfo }> {
  let url: URL;
  try { url = new URL(serviceUrl(target, "model-info")); }
  catch { return { reachable: false }; }
  if (target.profile) url.searchParams.set("profile", target.profile);
  const key = `${url}|${target.modelId}`;
  const hit = liveCache.get(key);
  if (useCache && hit && hit.expiresAt > Date.now()) return hit.body;
  try {
    const response = await fetch(url, { headers: inferenceHeaders(target, false), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return { reachable: false };
    const body = { reachable: true, info: sanitizeModelInfo(await response.json() as Record<string, unknown>) };
    liveCache.set(key, { body, expiresAt: Date.now() + 5 * 60_000 });
    return body;
  } catch {
    return { reachable: false };
  }
}
export function clearLiveInfoCache() { liveCache.clear(); }

/** A tiny synthetic leaf-like PNG used only to check the connection and contract. */
export const PROBE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAGAAAABICAIAAACGBWc0AAAB4UlEQVR42u2csXECMRREhUZVUIKLcEQFxNTAEFGEI4YaHLsCIhdBBYyHiBqc3TA2d5b0V/p7eBUQMXPSu92VdKd/i+vtEtTGWxQCARIgARIgARIgARIgtUct+V5+fdzk/O1j++7Vw0XnrUYmER5enQBBuLiQaguoEZeepFoB6obmT0yH0363euOaxVzoPLzu4bQffikU5IXmt5TuoVgUhAREQieE8PqytKNBroN40NzT+Tx/7VYEK2laOpC+WS1GaKuBDmQRYAJESOcHGjuj+B/oWHo7+918Dh2HDGKQz0ToAHckNYCo6JQKp5RRlK3ACvKVT4WtjCJKEg7SYo7yAdIpGkWUduZtMUjodArp/v5qKpzMqI6y1SwBkdBhzCD30KEGxCMcRosR0mFREJutuABxCofFYuR0ygDB33870skfS1Lo0AHit1V9BtldxkCnaBRR2qF4aM8TOqUmSBIO3mJFN4GKTqf3YplGY5vL62aYJFu1msUmbgghHYfTHWNXfSY6mDOKQxhxbiCMi1vMIc71ccMZOvalf3rWSEY9ewBsNYYTyfYzt4SVCSaLjR3WdnyFD39oVQ9oWjg8tRrOCpq2lap9VC+mikPfr7+oZjWoLFyABEhNgARIgARIgObZvgEWdi+K/2AR9wAAAABJRU5ErkJggg==";

export type TestCheck = { id: string; ok: boolean; detail: string };
export type TestReport = { ok: boolean; checks: TestCheck[]; info?: LiveInfo; latencyMs: number | null; dummy: boolean };

/**
 * Checks a model endpoint end to end: health, model card, class order, profile,
 * members, and one real /predict on a synthetic probe image validated against the
 * same contract the scan flow uses. Nothing is stored.
 */
export async function testTarget(target: Target, env: InferenceEnv): Promise<TestReport> {
  const checks: TestCheck[] = [];
  const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });

  try {
    const r = await fetch(serviceUrl(target, "health"), { headers: inferenceHeaders(target, false), signal: AbortSignal.timeout(timeoutMs(env)) });
    add("health", r.ok, r.ok ? "Service is up." : `/health answered HTTP ${r.status}.`);
  } catch (e) {
    add("health", false, e instanceof Error && e.name === "TimeoutError" ? "No answer in time (a sleeping free host can take a minute — try again)." : "Service could not be reached.");
  }

  const live = await fetchLiveInfo(target, false);
  const info = live.info;
  add("model_info", live.reachable, live.reachable ? `Bundle ${info?.bundleId || "?"}` : "/model-info could not be read.");
  if (info) {
    const orderOk = (info.classOrder || []).join(",") === STUDY_CLASS_ORDER.join(",");
    add("class_order", orderOk, orderOk ? "healthy, fungal, mosaic_virus" : `Service class order is ${(info.classOrder || []).join(", ") || "missing"}.`);
    if (target.profile) {
      const known = info.profiles.some(p => p.id === target.profile) || info.profile === target.profile;
      add("profile", known, known ? `Profile ${target.profile} exists.` : `Profile ${target.profile} is not in this bundle (available: ${info.profiles.map(p => p.id).join(", ") || "default only"}).`);
    }
    if (target.entry?.members.length) {
      const served = info.members.map(m => m.name).join(",");
      const same = served === target.entry.members.join(",");
      add("members", same, same ? `Members: ${served.split(",").join(", ")}` : `Registered members (${target.entry.members.join(", ")}) differ from the service (${served || "none"}).`);
    }
    add("not_dummy", !info.dummy, info.dummy ? "This is a DUMMY test bundle — predictions are meaningless." : "Real (non-dummy) bundle.");
  }

  let latencyMs: number | null = null;
  try {
    const started = Date.now();
    const result = await predict(target, PROBE_PNG_BASE64, "image/png", env, STUDY_CLASS_ORDER);
    latencyMs = Date.now() - started;
    add("predict", true, `Contract OK (${result.contractVersion}); ${result.members.length} member output(s); ${latencyMs} ms.`);
  } catch (e) {
    add("predict", false, e instanceof ApiError ? e.message : "Prediction request failed.");
  }

  const required = checks.filter(c => c.id !== "not_dummy");
  return { ok: required.every(c => c.ok), checks, info, latencyMs, dummy: Boolean(info?.dummy) };
}