/**
 * Model registry: which trained model the app uses, kept in Firestore so an
 * administrator can add, test and switch models from the admin console without
 * redeploying anything.
 *
 *   models/{id}           public metadata shown in the app (no secrets)
 *   modelSecrets/{id}     endpoint URL + tokens for "custom" endpoints (no client access)
 *   settings/inference    { activeModelId } — the single active model
 *   modelEvents/{auto}    audit trail (created, updated, activated, retired, deleted)
 *
 * Only the Worker writes these documents (Firestore rules deny client writes).
 * A model with endpointMode "default" uses the Worker's AI_INFERENCE_URL /
 * AI_INFERENCE_TOKEN secrets, so the thesis presets work as soon as the inference
 * service is deployed; "custom" models point to their own service.
 */
import { ApiError } from "./errors";

export const STUDY_CLASS_ORDER = ["healthy", "fungal", "mosaic_virus"];
export const FUSION_METHODS = ["uniform_soft_voting", "weighted_soft_voting", "single_model"] as const;
export const MODEL_STATUSES = ["active", "standby", "retired"] as const;
export const THESIS_ROLES = ["primary", "comparison", "other"] as const;
export const ENVIRONMENT_MODEL_ID = "environment-default";

export type EvaluationRow = {
  label: string;
  cohort: string;
  accuracy: number | null;
  macroF1: number | null;
  auc: number | null;
  note: string;
};

export type RegistryModel = {
  id: string;
  name: string;
  version: string;
  description: string;
  descriptionBn: string;
  status: (typeof MODEL_STATUSES)[number];
  thesisRole: (typeof THESIS_ROLES)[number];
  architecture: "ensemble" | "single";
  members: string[];
  fusionMethod: (typeof FUSION_METHODS)[number];
  /** Profile inside the inference bundle (null = the service's default profile). */
  profile: string | null;
  regime: string;
  checkpointPolicy: string;
  seed: number | null;
  inputSize: number | null;
  classOrder: string[];
  endpointMode: "default" | "custom";
  evaluation: EvaluationRow[];
  notes: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  activatedAt: string | null;
};

export type ModelSecret = { predictUrl?: string; token?: string; hfToken?: string };

const ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const NAME_RE = /^[a-z0-9_]{1,60}$/;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const bad = (message: string) => new ApiError(400, "INVALID_MODEL", message);

function str(raw: unknown, field: string, max: number, required = false): string {
  if (raw === undefined || raw === null) {
    if (required) throw bad(`${field} is required.`);
    return "";
  }
  if (typeof raw !== "string") throw bad(`${field} must be text.`);
  const value = raw.trim();
  if (required && !value) throw bad(`${field} is required.`);
  if (value.length > max) throw bad(`${field} must be at most ${max} characters.`);
  return value;
}

function intOrNull(raw: unknown, field: string, min: number, max: number): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number between ${min} and ${max}.`);
  return n;
}

function percentOrNull(raw: unknown, field: string): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(`${field} must be a percentage between 0 and 100.`);
  return Math.round(n * 100) / 100;
}

function oneOf<T extends string>(raw: unknown, field: string, allowed: readonly T[], fallback?: T): T {
  if ((raw === undefined || raw === null || raw === "") && fallback !== undefined) return fallback;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) throw bad(`${field} must be one of: ${allowed.join(", ")}.`);
  return raw as T;
}

function evaluationRows(raw: unknown): EvaluationRow[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) throw bad("evaluation must be a list of at most 8 rows.");
  return raw.map((r, i) => {
    const row = (r || {}) as Record<string, unknown>;
    return {
      label: str(row.label, `evaluation[${i}].label`, 120, true),
      cohort: str(row.cohort, `evaluation[${i}].cohort`, 200),
      accuracy: percentOrNull(row.accuracy, `evaluation[${i}].accuracy`),
      macroF1: percentOrNull(row.macroF1, `evaluation[${i}].macroF1`),
      auc: percentOrNull(row.auc, `evaluation[${i}].auc`),
      note: str(row.note, `evaluation[${i}].note`, 300)
    };
  });
}

/** Normalizes an endpoint URL to the service's /predict URL (https only, except local development). */
export function normalizePredictUrl(raw: unknown, allowInsecureLocal: boolean): string {
  const text = str(raw, "endpoint URL", 500, true);
  let url: URL;
  try { url = new URL(text); } catch { throw bad("endpoint URL is not a valid URL."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(allowInsecureLocal && local && url.protocol === "http:")) {
    throw bad("endpoint URL must start with https:// (http:// is allowed only for localhost during development).");
  }
  if (url.username || url.password) throw bad("Do not put credentials in the endpoint URL; use the token field.");
  url.hash = "";
  url.search = "";
  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/predict")) path = `${path}/predict`;
  url.pathname = path;
  return url.toString();
}

export type ModelInput = {
  model: Partial<RegistryModel>;
  /** undefined = keep; "" = clear. */
  secret: { predictUrl?: string; token?: string; hfToken?: string };
};

/**
 * Validates an admin create/update request. With `partial`, absent fields stay unchanged.
 * The class order is fixed by the thesis taxonomy: a model that outputs other classes
 * cannot be registered (the Worker would reject every prediction anyway).
 */
export function validateModelInput(raw: unknown, opts: { partial: boolean; allowInsecureLocal: boolean }): ModelInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("Send the model as a JSON object.");
  const body = raw as Record<string, unknown>;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const model: Partial<RegistryModel> = {};
  const want = (k: string) => !opts.partial || has(k);

  if (!opts.partial) {
    const id = str(body.id, "id", 64, true).toLowerCase();
    if (!ID_RE.test(id) || id === ENVIRONMENT_MODEL_ID) throw bad("id must be 3–64 characters: lowercase letters, digits and hyphens.");
    model.id = id;
  }
  if (want("name")) model.name = str(body.name, "name", 120, true);
  if (want("version")) model.version = str(body.version, "version", 30, true);
  if (want("description")) model.description = str(body.description, "description", 1000);
  if (want("descriptionBn")) model.descriptionBn = str(body.descriptionBn, "descriptionBn", 1000);
  if (want("thesisRole")) model.thesisRole = oneOf(body.thesisRole, "thesisRole", THESIS_ROLES, "other");
  if (want("members")) {
    const members = body.members;
    if (!Array.isArray(members) || !members.length || members.length > 9) throw bad("members must list 1–9 backbone names.");
    const names = members.map(m => str(m, "member name", 60, true));
    if (names.some(n => !NAME_RE.test(n)) || new Set(names).size !== names.length) throw bad("member names must be unique, lowercase, e.g. convnext_tiny.");
    model.members = names;
    model.architecture = names.length === 1 ? "single" : "ensemble";
  }
  if (want("fusionMethod")) model.fusionMethod = oneOf(body.fusionMethod, "fusionMethod", FUSION_METHODS);
  if (want("profile")) {
    const profile = body.profile === null || body.profile === "" ? null : str(body.profile, "profile", 40);
    if (profile && !PROFILE_RE.test(profile)) throw bad("profile must be lowercase letters, digits, - or _ (max 40).");
    model.profile = profile || null;
  }
  if (want("regime")) model.regime = str(body.regime, "regime", 20);
  if (want("checkpointPolicy")) model.checkpointPolicy = str(body.checkpointPolicy, "checkpointPolicy", 40);
  if (want("seed")) model.seed = intOrNull(body.seed, "seed", 0, 2_147_483_647);
  if (want("inputSize")) model.inputSize = intOrNull(body.inputSize, "inputSize", 32, 1024);
  if (want("evaluation")) model.evaluation = evaluationRows(body.evaluation);
  if (want("notes")) model.notes = str(body.notes, "notes", 2000);
  if (has("classOrder") && (!Array.isArray(body.classOrder) || body.classOrder.join(",") !== STUDY_CLASS_ORDER.join(","))) {
    throw bad(`classOrder must be exactly ${STUDY_CLASS_ORDER.join(", ")} (the thesis taxonomy).`);
  }
  if (!opts.partial) model.classOrder = [...STUDY_CLASS_ORDER];
  if (has("status")) {
    const status = oneOf(body.status, "status", MODEL_STATUSES);
    if (status === "active") throw bad("Use the Activate action to make a model active.");
    model.status = status;
  }

  const secret: ModelInput["secret"] = {};
  if (want("endpoint")) {
    const endpoint = (body.endpoint || { mode: "default" }) as Record<string, unknown>;
    const mode = oneOf(endpoint.mode, "endpoint.mode", ["default", "custom"] as const, "default");
    model.endpointMode = mode;
    if (mode === "custom") {
      if (endpoint.url !== undefined || !opts.partial) secret.predictUrl = normalizePredictUrl(endpoint.url, opts.allowInsecureLocal);
      if (typeof endpoint.token === "string" && endpoint.token.trim()) secret.token = str(endpoint.token, "token", 500);
      if (typeof endpoint.hfToken === "string" && endpoint.hfToken.trim()) secret.hfToken = str(endpoint.hfToken, "hfToken", 500);
      if (endpoint.clearToken === true) secret.token = "";
      if (endpoint.clearHfToken === true) secret.hfToken = "";
    } else {
      secret.predictUrl = "";
      secret.token = "";
      secret.hfToken = "";
    }
  }
  if (model.fusionMethod === "single_model" && model.members && model.members.length !== 1) throw bad("single_model needs exactly one member.");
  if (model.members && model.members.length === 1 && model.fusionMethod && model.fusionMethod !== "single_model") {
    throw bad("A single backbone uses fusionMethod single_model.");
  }
  return { model, secret };
}

/** Fills defaults for a new registry entry. */
export function newRegistryModel(model: Partial<RegistryModel>, by: string, now: string): RegistryModel {
  const members = model.members || [];
  return {
    id: model.id!,
    name: model.name || model.id!,
    version: model.version || "1.0.0",
    description: model.description || "",
    descriptionBn: model.descriptionBn || "",
    status: "standby",
    thesisRole: model.thesisRole || "other",
    architecture: members.length === 1 ? "single" : "ensemble",
    members,
    fusionMethod: model.fusionMethod || (members.length === 1 ? "single_model" : "uniform_soft_voting"),
    profile: model.profile ?? null,
    regime: model.regime || "",
    checkpointPolicy: model.checkpointPolicy || "",
    seed: model.seed ?? null,
    inputSize: model.inputSize ?? null,
    classOrder: [...STUDY_CLASS_ORDER],
    endpointMode: model.endpointMode || "default",
    evaluation: model.evaluation || [],
    notes: model.notes || "",
    createdAt: now,
    updatedAt: now,
    updatedBy: by,
    activatedAt: null
  };
}

/** Coerces a Firestore document into a RegistryModel (tolerates older/partial documents). */
export function toRegistryModel(id: string, data: Record<string, unknown>): RegistryModel {
  const text = (v: unknown) => typeof v === "string" ? v : "";
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
  const members = Array.isArray(data.members) ? data.members.filter((m): m is string => typeof m === "string") : [];
  const status = MODEL_STATUSES.includes(data.status as never) ? data.status as RegistryModel["status"] : "standby";
  const role = THESIS_ROLES.includes(data.thesisRole as never) ? data.thesisRole as RegistryModel["thesisRole"] : "other";
  const fusion = FUSION_METHODS.includes(data.fusionMethod as never) ? data.fusionMethod as RegistryModel["fusionMethod"] : "uniform_soft_voting";
  const evaluation = Array.isArray(data.evaluation) ? data.evaluation.slice(0, 8).map(r => {
    const row = (r || {}) as Record<string, unknown>;
    return { label: text(row.label), cohort: text(row.cohort), accuracy: num(row.accuracy), macroF1: num(row.macroF1), auc: num(row.auc), note: text(row.note) };
  }) : [];
  return {
    id,
    name: text(data.name) || id,
    version: text(data.version),
    description: text(data.description),
    descriptionBn: text(data.descriptionBn),
    status,
    thesisRole: role,
    architecture: members.length === 1 ? "single" : "ensemble",
    members,
    fusionMethod: fusion,
    profile: typeof data.profile === "string" && data.profile ? data.profile : null,
    regime: text(data.regime),
    checkpointPolicy: text(data.checkpointPolicy),
    seed: num(data.seed),
    inputSize: num(data.inputSize),
    classOrder: Array.isArray(data.classOrder) ? data.classOrder.filter((c): c is string => typeof c === "string") : [...STUDY_CLASS_ORDER],
    endpointMode: data.endpointMode === "custom" ? "custom" : "default",
    evaluation,
    notes: text(data.notes),
    createdAt: text(data.createdAt),
    updatedAt: text(data.updatedAt),
    updatedBy: text(data.updatedBy),
    activatedAt: text(data.activatedAt) || null
  };
}

/**
 * The thesis models (BI-EDE T3 regime, seed 42, Challenge checkpoint). All three are
 * profiles of ONE exported bundle, so they share the default inference endpoint.
 * Evaluation numbers are the verified thesis results on the external field test
 * set (1,568 images), Challenge checkpoints, mean of three seeds (42/123/2026).
 * The app serves only seed 42, so its own field performance can differ.
 */
const THESIS_COHORT = "External field test · 1,568 images (512/507/549) · Challenge checkpoint · mean of 3 seeds";
const THESIS_NOTE = "Thesis result. The app serves seed 42 only; no number here was measured on app uploads.";
const T3_MEMBERS = ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"];

export const THESIS_PRESETS: Partial<RegistryModel>[] = [
  {
    id: "bi-ede-t3-uniform",
    name: "BI-EDE T3 Uniform Ensemble",
    version: "1.0.0",
    thesisRole: "primary",
    description: "Primary thesis method: MobileNetV3-Small, EfficientNet-B0 and ConvNeXt-Tiny trained with background randomization and Jensen–Shannon paired-view consistency (regime T3, λ = 0.1), fused by uniform soft voting.",
    descriptionBn: "থিসিসের মূল পদ্ধতি: পটভূমি পরিবর্তন ও Jensen–Shannon জোড়া-ছবি consistency দিয়ে প্রশিক্ষিত (regime T3, λ = 0.1) MobileNetV3-Small, EfficientNet-B0 ও ConvNeXt-Tiny — তিনটির probability-র সমান গড় (uniform soft voting)।",
    members: T3_MEMBERS,
    fusionMethod: "uniform_soft_voting",
    profile: "t3_uniform",
    regime: "T3",
    checkpointPolicy: "best_challenge",
    seed: 42,
    inputSize: 384,
    endpointMode: "default",
    evaluation: [{ label: "External field test (thesis)", cohort: THESIS_COHORT, accuracy: 51.02, macroF1: 45.46, auc: 92.85, note: THESIS_NOTE }],
    notes: "Default model of the prototype interface (thesis §4.4.2)."
  },
  {
    id: "bi-ede-t3-weighted",
    name: "BI-EDE T3 Weighted Ensemble",
    version: "1.0.0",
    thesisRole: "comparison",
    description: "Same three T3 backbones fused with frozen weights fitted on the source fusion split (secondary fusion method).",
    descriptionBn: "একই তিনটি T3 backbone, source fusion split-এ নির্ধারিত frozen weight দিয়ে একত্র করা (দ্বিতীয় fusion পদ্ধতি)।",
    members: T3_MEMBERS,
    fusionMethod: "weighted_soft_voting",
    profile: "t3_weighted",
    regime: "T3",
    checkpointPolicy: "best_challenge",
    seed: 42,
    inputSize: 384,
    endpointMode: "default",
    evaluation: [{ label: "External field test (thesis)", cohort: THESIS_COHORT, accuracy: 64.05, macroF1: 61.8, auc: 95.35, note: THESIS_NOTE }],
    notes: "Comparison model. Weights are read from the frozen ensemble record when the bundle is exported."
  },
  {
    id: "bi-ede-t3-convnext",
    name: "BI-EDE T3 ConvNeXt-Tiny",
    version: "1.0.0",
    thesisRole: "comparison",
    description: "ConvNeXt-Tiny alone from the T3 regime — the best single model on the external field test set in the thesis.",
    descriptionBn: "T3 regime-এর শুধু ConvNeXt-Tiny — থিসিসে বাহ্যিক মাঠের টেস্ট সেটে সবচেয়ে ভালো একক মডেল।",
    members: ["convnext_tiny"],
    fusionMethod: "single_model",
    profile: "t3_convnext",
    regime: "T3",
    checkpointPolicy: "best_challenge",
    seed: 42,
    inputSize: 384,
    endpointMode: "default",
    evaluation: [{ label: "External field test (thesis)", cohort: THESIS_COHORT, accuracy: 75.68, macroF1: 74.95, auc: 96.56, note: THESIS_NOTE }],
    notes: "Comparison model (single backbone)."
  }
];
