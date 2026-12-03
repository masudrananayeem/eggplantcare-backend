/**
 * Active-model resolution and the admin model API.
 * See registry.ts for the Firestore layout.
 */
import { ApiError } from "./errors";
import {
  commitFirestore, getAccessToken, getFirestoreDocument, googleConfigured, listFirestoreDocuments,
  fromFirestoreFields, type FsWrite, type GoogleEnv
} from "./google";
import {
  ENVIRONMENT_MODEL_ID, newRegistryModel, THESIS_PRESETS, toRegistryModel, validateModelInput,
  type RegistryModel
} from "./registry";
import { clearLiveInfoCache, environmentTarget, fetchLiveInfo, testTarget, type InferenceEnv, type Target } from "./inference";

export type ModelEnv = GoogleEnv & InferenceEnv & { ENVIRONMENT?: string };
export type RegistryState = "active" | "empty" | "unavailable" | "not_configured";
export type ActiveResolution = { target: Target | null; registry: RegistryState; activeModelId: string | null };

const ACTIVE_TTL_MS = 20_000;
let activeCache: { expiresAt: number; value: ActiveResolution; key: string } | null = null;

export function invalidateModelCaches() {
  activeCache = null;
  clearLiveInfoCache();
}

/** Builds the inference target for one registered model (or the environment default). */
export async function targetForModel(env: ModelEnv, modelId: string): Promise<Target | null> {
  if (modelId === ENVIRONMENT_MODEL_ID) return environmentTarget(env);
  const doc = await getFirestoreDocument(env, "models", modelId);
  if (!doc) return null;
  const entry = toRegistryModel(modelId, doc);
  return targetForEntry(env, entry);
}

async function targetForEntry(env: ModelEnv, entry: RegistryModel): Promise<Target | null> {
  if (entry.endpointMode === "custom") {
    const secret = await getFirestoreDocument(env, "modelSecrets", entry.id);
    const predictUrl = typeof secret?.predictUrl === "string" ? secret.predictUrl : "";
    if (!predictUrl) return null;
    return {
      modelId: entry.id, entry, source: "registry", predictUrl,
      token: typeof secret?.token === "string" && secret.token ? secret.token : undefined,
      hfToken: typeof secret?.hfToken === "string" && secret.hfToken ? secret.hfToken : undefined,
      profile: entry.profile
    };
  }
  const base = environmentTarget(env);
  if (!base) return null;
  return { ...base, modelId: entry.id, entry, source: "registry", profile: entry.profile ?? base.profile };
}

/**
 * The model the app uses right now. Without a registry entry the Worker falls back
 * to its AI_INFERENCE_URL secret ("environment-default"), so older deployments keep working.
 */
export async function resolveActive(env: ModelEnv): Promise<ActiveResolution> {
  if (!googleConfigured(env)) {
    return { target: environmentTarget(env), registry: "not_configured", activeModelId: null };
  }
  const key = `${env.FIREBASE_PROJECT_ID}|${env.AI_INFERENCE_URL || ""}`;
  if (activeCache && activeCache.key === key && activeCache.expiresAt > Date.now()) return activeCache.value;
  let value: ActiveResolution;
  try {
    const settings = await getFirestoreDocument(env, "settings", "inference");
    const activeModelId = typeof settings?.activeModelId === "string" && settings.activeModelId ? settings.activeModelId : null;
    if (!activeModelId) value = { target: environmentTarget(env), registry: "empty", activeModelId: null };
    else value = { target: await targetForModel(env, activeModelId), registry: "active", activeModelId };
  } catch (error) {
    console.error("Model registry unavailable", error instanceof Error ? error.message : error);
    value = { target: environmentTarget(env), registry: "unavailable", activeModelId: null };
  }
  activeCache = { expiresAt: Date.now() + ACTIVE_TTL_MS, value, key };
  return value;
}

/** Target for a scan: refuses to guess when the registry cannot be read. */
export async function requireActiveTarget(env: ModelEnv): Promise<Target> {
  const active = await resolveActive(env);
  if (active.registry === "unavailable") {
    throw new ApiError(503, "MODEL_REGISTRY_UNAVAILABLE", "The model settings could not be read. Please try again in a minute.");
  }
  if (!active.target) {
    throw new ApiError(503, "AI_NOT_CONFIGURED", active.activeModelId
      ? "The active model has no reachable endpoint configured. Ask the administrator to check the model settings."
      : "AI model integration is not configured yet. Ask the administrator to connect the trained model.");
  }
  return active.target;
}

/** Registry fields safe for anyone: no endpoint, tokens or admin identities. */
export function publicModel(entry: RegistryModel) {
  const { updatedBy: _by, endpointMode: _mode, ...rest } = entry;
  return rest;
}

/** GET /api/model — what the app shows on "About the model". */
export async function activeModelCard(env: ModelEnv) {
  const active = await resolveActive(env);
  if (!active.target) return { configured: false, source: active.registry === "active" ? "registry" : null, active: null, registry: active.registry };
  const live = await fetchLiveInfo(active.target);
  return {
    configured: true,
    reachable: live.reachable,
    source: active.target.source,
    registry: active.registry,
    active: active.target.entry ? publicModel(active.target.entry) : null,
    info: live.info
  };
}

/** GET /api/models — public list of registered (non-retired) models. */
export async function listPublicModels(env: ModelEnv) {
  if (!googleConfigured(env)) return { activeModelId: null, models: [] };
  const [settings, docs] = await Promise.all([
    getFirestoreDocument(env, "settings", "inference"),
    listFirestoreDocuments(env, "models")
  ]);
  const models = docs.map(d => toRegistryModel(d.id, d.data)).filter(m => m.status !== "retired").map(publicModel);
  return { activeModelId: typeof settings?.activeModelId === "string" ? settings.activeModelId : null, models };
}

// ---------------------------------------------------------------------------
// Admin API (Firebase ID token with the admin custom claim)
// ---------------------------------------------------------------------------

type AdminUser = { uid: string; email: string };

let eventSeq = 0;
function eventWrite(action: string, modelId: string, by: AdminUser, detail = ""): FsWrite {
  const at = new Date().toISOString();
  // Sortable id: events written in the same request keep their order.
  const id = `${String(Date.now()).padStart(15, "0")}-${String(eventSeq++ % 1000).padStart(3, "0")}-${crypto.randomUUID().slice(0, 6)}`;
  return { kind: "set", collection: "modelEvents", id, exists: false, data: { action, modelId, by: by.email || by.uid, uid: by.uid, at, detail: detail.slice(0, 500) } };
}

async function recentEvents(env: ModelEnv, limit = 25) {
  const token = await getAccessToken(env);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents:runQuery`;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "modelEvents" }], orderBy: [{ field: { fieldPath: "at" }, direction: "DESCENDING" }, { field: { fieldPath: "__name__" }, direction: "DESCENDING" }], limit } })
  });
  if (!response.ok) return [];
  const rows = await response.json() as { document?: { name: string; fields?: Record<string, Record<string, unknown>> } }[];
  return rows.filter(r => r.document).map(r => {
    const data = fromFirestoreFields(r.document!.fields || {});
    return { id: r.document!.name.split("/").pop(), action: String(data.action || ""), modelId: String(data.modelId || ""), by: String(data.by || ""), at: String(data.at || ""), detail: String(data.detail || "") };
  });
}

function requireRegistry(env: ModelEnv) {
  if (!googleConfigured(env)) {
    throw new ApiError(503, "DATABASE_NOT_CONFIGURED", "The Worker needs its Firebase service-account secrets before models can be managed.");
  }
}

function defaultEndpointInfo(env: ModelEnv) {
  let host: string | null = null;
  try { host = env.AI_INFERENCE_URL ? new URL(env.AI_INFERENCE_URL).origin : null; } catch { host = null; }
  return { configured: Boolean(env.AI_INFERENCE_URL), url: host, hasToken: Boolean(env.AI_INFERENCE_TOKEN), hasHfToken: Boolean(env.AI_HF_TOKEN), profile: env.AI_PROFILE || null };
}

async function adminView(env: ModelEnv, entry: RegistryModel) {
  let endpoint: { mode: "default" | "custom"; url: string | null; hasToken: boolean; hasHfToken: boolean };
  if (entry.endpointMode === "custom") {
    const secret = await getFirestoreDocument(env, "modelSecrets", entry.id);
    endpoint = {
      mode: "custom",
      url: typeof secret?.predictUrl === "string" ? secret.predictUrl : null,
      hasToken: Boolean(secret?.token),
      hasHfToken: Boolean(secret?.hfToken)
    };
  } else {
    const d = defaultEndpointInfo(env);
    endpoint = { mode: "default", url: d.url, hasToken: d.hasToken, hasHfToken: d.hasHfToken };
  }
  return { ...entry, endpoint };
}

export async function adminListModels(env: ModelEnv) {
  requireRegistry(env);
  const [settings, docs, events] = await Promise.all([
    getFirestoreDocument(env, "settings", "inference"),
    listFirestoreDocuments(env, "models"),
    recentEvents(env)
  ]);
  const entries = docs.map(d => toRegistryModel(d.id, d.data))
    .sort((a, b) => (a.status === "active" ? -1 : b.status === "active" ? 1 : 0) || a.name.localeCompare(b.name));
  return {
    activeModelId: typeof settings?.activeModelId === "string" ? settings.activeModelId : null,
    models: await Promise.all(entries.map(e => adminView(env, e))),
    events,
    defaultEndpoint: defaultEndpointInfo(env),
    presets: THESIS_PRESETS.map(p => ({ id: p.id!, name: p.name!, installed: docs.some(d => d.id === p.id) }))
  };
}

async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get("Content-Length") || 0) > 32_768) throw new ApiError(413, "REQUEST_TOO_LARGE", "Request body is too large.");
  const text = await request.text();
  if (text.length > 32_768) throw new ApiError(413, "REQUEST_TOO_LARGE", "Request body is too large.");
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON."); }
}

function secretData(secret: { predictUrl?: string; token?: string; hfToken?: string }) {
  return { predictUrl: secret.predictUrl || "", token: secret.token || "", hfToken: secret.hfToken || "" };
}

export async function adminCreateModel(request: Request, env: ModelEnv, user: AdminUser) {
  requireRegistry(env);
  const { model, secret } = validateModelInput(await readJson(request), { partial: false, allowInsecureLocal: env.ENVIRONMENT === "development" });
  if (!model.members?.length) throw new ApiError(400, "INVALID_MODEL", "members is required.");
  const now = new Date().toISOString();
  const entry = newRegistryModel(model, user.email || user.uid, now);
  if (entry.endpointMode === "custom" && !secret.predictUrl) throw new ApiError(400, "INVALID_MODEL", "A custom endpoint needs its URL.");
  const writes: FsWrite[] = [{ kind: "set", collection: "models", id: entry.id, data: entry, exists: false }];
  if (entry.endpointMode === "custom") writes.push({ kind: "set", collection: "modelSecrets", id: entry.id, data: secretData(secret) });
  writes.push(eventWrite("created", entry.id, user, `${entry.name} ${entry.version}`));
  try { await commitFirestore(env, writes); }
  catch (e) {
    if (e instanceof ApiError && e.code === "ALREADY_EXISTS") throw new ApiError(409, "MODEL_EXISTS", `A model with id "${entry.id}" already exists.`);
    throw e;
  }
  invalidateModelCaches();
  return { model: await adminView(env, entry) };
}

export async function adminUpdateModel(request: Request, env: ModelEnv, user: AdminUser, id: string) {
  requireRegistry(env);
  const existingDoc = await getFirestoreDocument(env, "models", id);
  if (!existingDoc) throw new ApiError(404, "MODEL_NOT_FOUND", "Model not found.");
  const existing = toRegistryModel(id, existingDoc);
  const { model, secret } = validateModelInput(await readJson(request), { partial: true, allowInsecureLocal: env.ENVIRONMENT === "development" });
  if (model.status === "retired" && existing.status === "active") {
    throw new ApiError(409, "MODEL_IS_ACTIVE", "Activate another model before retiring the active one.");
  }
  if (model.status === "standby" && existing.status === "active") {
    throw new ApiError(409, "MODEL_IS_ACTIVE", "The active model stays active until another model is activated.");
  }
  const merged: RegistryModel = { ...existing, ...model, id, updatedAt: new Date().toISOString(), updatedBy: user.email || user.uid };
  merged.architecture = merged.members.length === 1 ? "single" : "ensemble";
  if (merged.members.length === 1 && merged.fusionMethod !== "single_model") merged.fusionMethod = "single_model";
  if (merged.members.length > 1 && merged.fusionMethod === "single_model") {
    throw new ApiError(400, "INVALID_MODEL", "An ensemble needs uniform_soft_voting or weighted_soft_voting.");
  }
  const writes: FsWrite[] = [{ kind: "set", collection: "models", id, data: merged, exists: true }];
  if (merged.endpointMode === "custom") {
    const current = (await getFirestoreDocument(env, "modelSecrets", id)) || {};
    const next = {
      predictUrl: secret.predictUrl !== undefined ? secret.predictUrl : String(current.predictUrl || ""),
      token: secret.token !== undefined ? secret.token : String(current.token || ""),
      hfToken: secret.hfToken !== undefined ? secret.hfToken : String(current.hfToken || "")
    };
    if (!next.predictUrl) throw new ApiError(400, "INVALID_MODEL", "A custom endpoint needs its URL.");
    writes.push({ kind: "set", collection: "modelSecrets", id, data: next });
  } else if (existing.endpointMode === "custom") {
    writes.push({ kind: "delete", collection: "modelSecrets", id });
  }
  const changed = Object.keys(model).filter(k => k !== "id").join(", ") + (Object.keys(secret).length ? " (endpoint)" : "");
  writes.push(eventWrite(model.status && model.status !== existing.status ? model.status === "retired" ? "retired" : "restored" : "updated", id, user, changed));
  await commitFirestore(env, writes);
  invalidateModelCaches();
  return { model: await adminView(env, merged) };
}

export async function adminTestModel(env: ModelEnv, id: string) {
  requireRegistry(env);
  const target = await targetForModel(env, id);
  if (!target) {
    const exists = id === ENVIRONMENT_MODEL_ID ? false : Boolean(await getFirestoreDocument(env, "models", id));
    if (!exists) throw new ApiError(404, "MODEL_NOT_FOUND", "Model not found.");
    return { report: { ok: false, checks: [{ id: "endpoint", ok: false, detail: "No endpoint configured (set AI_INFERENCE_URL on the Worker, or give this model a custom endpoint)." }], latencyMs: null, dummy: false } };
  }
  return { report: await testTarget(target, env) };
}

export async function adminActivateModel(request: Request, env: ModelEnv, user: AdminUser, id: string) {
  requireRegistry(env);
  const body = (await readJson(request)) as { force?: unknown };
  const force = body?.force === true;
  const doc = await getFirestoreDocument(env, "models", id);
  if (!doc) throw new ApiError(404, "MODEL_NOT_FOUND", "Model not found.");
  const entry = toRegistryModel(id, doc);
  if (entry.status === "retired") throw new ApiError(409, "MODEL_RETIRED", "Restore this model before activating it.");
  const target = await targetForEntry(env, entry);
  let report: Awaited<ReturnType<typeof testTarget>> | null = null;
  if (!target) {
    if (!force) throw new ApiError(409, "MODEL_NOT_REACHABLE", "This model has no endpoint configured yet.");
  } else {
    report = await testTarget(target, env);
    if (!force && !report.ok) return { activated: false, report, code: "MODEL_TEST_FAILED" };
    if (!force && report.dummy) return { activated: false, report, code: "MODEL_IS_DUMMY" };
  }
  const settings = await getFirestoreDocument(env, "settings", "inference");
  const previous = typeof settings?.activeModelId === "string" ? settings.activeModelId : null;
  const now = new Date().toISOString();
  const by = user.email || user.uid;
  const writes: FsWrite[] = [
    { kind: "set", collection: "settings", id: "inference", data: { activeModelId: id, updatedAt: now, updatedBy: by } },
    { kind: "set", collection: "models", id, data: { status: "active", activatedAt: now, updatedAt: now, updatedBy: by }, mask: ["status", "activatedAt", "updatedAt", "updatedBy"], exists: true }
  ];
  if (previous && previous !== id && previous !== ENVIRONMENT_MODEL_ID && await getFirestoreDocument(env, "models", previous)) {
    writes.push({ kind: "set", collection: "models", id: previous, data: { status: "standby", updatedAt: now }, mask: ["status", "updatedAt"], exists: true });
  }
  writes.push(eventWrite("activated", id, user, `${previous ? `replaced ${previous}` : "first active model"}${force ? " (forced without a passing test)" : ""}`));
  await commitFirestore(env, writes);
  invalidateModelCaches();
  return { activated: true, report, previousModelId: previous };
}

export async function adminDeleteModel(env: ModelEnv, user: AdminUser, id: string) {
  requireRegistry(env);
  const doc = await getFirestoreDocument(env, "models", id);
  if (!doc) throw new ApiError(404, "MODEL_NOT_FOUND", "Model not found.");
  const entry = toRegistryModel(id, doc);
  const settings = await getFirestoreDocument(env, "settings", "inference");
  if (entry.status !== "retired" || settings?.activeModelId === id) {
    throw new ApiError(409, "MODEL_NOT_RETIRED", "Only retired, inactive models can be deleted. Saved scans keep their own model details.");
  }
  await commitFirestore(env, [
    { kind: "delete", collection: "models", id, exists: true },
    { kind: "delete", collection: "modelSecrets", id },
    eventWrite("deleted", id, user, `${entry.name} ${entry.version}`)
  ]);
  invalidateModelCaches();
  return { deleted: true };
}

/** Adds any missing thesis presets; makes the primary one active when nothing is active yet. */
export async function adminInstallPresets(env: ModelEnv, user: AdminUser) {
  requireRegistry(env);
  const [docs, settings] = await Promise.all([listFirestoreDocuments(env, "models"), getFirestoreDocument(env, "settings", "inference")]);
  const have = new Set(docs.map(d => d.id));
  const now = new Date().toISOString();
  const by = user.email || user.uid;
  const writes: FsWrite[] = [];
  const added: string[] = [];
  const activeId = typeof settings?.activeModelId === "string" && settings.activeModelId ? settings.activeModelId : null;
  for (const preset of THESIS_PRESETS) {
    if (have.has(preset.id!)) continue;
    const entry = newRegistryModel(preset, by, now);
    if (!activeId && preset.thesisRole === "primary") { entry.status = "active"; entry.activatedAt = now; }
    writes.push({ kind: "set", collection: "models", id: entry.id, data: entry, exists: false });
    writes.push(eventWrite("created", entry.id, user, "thesis preset"));
    added.push(entry.id);
  }
  const primary = THESIS_PRESETS.find(p => p.thesisRole === "primary")!.id!;
  if (!activeId && added.includes(primary)) {
    writes.push({ kind: "set", collection: "settings", id: "inference", data: { activeModelId: primary, updatedAt: now, updatedBy: by } });
    writes.push(eventWrite("activated", primary, user, "thesis preset (first active model)"));
  }
  if (writes.length) await commitFirestore(env, writes);
  invalidateModelCaches();
  return { added, activeModelId: activeId || (added.includes(primary) ? primary : null) };
}
