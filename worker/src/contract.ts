/**
 * Inference response contract for the BI-EDE thesis model.
 *
 * The study protocol (v2.1) fixes a three-class canonical order:
 *   0 healthy, 1 fungal, 2 mosaic_virus
 * and three independently trained backbones fused by probability averaging
 * (uniform soft voting = primary, validation-fitted weighted = secondary).
 *
 * This module is pure (no I/O) so it can be unit-tested. It accepts:
 *  - contract v2  ("bi-ede-inference/2"): full probability vector, per-member
 *    probabilities and model-bundle metadata (produced by /inference-service);
 *  - legacy v1: { disease, classId, confidence, topPredictions? } — kept for
 *    backward compatibility, but restricted to the canonical class IDs.
 * Anything outside the canonical class set is rejected rather than shown.
 */
import { ApiError } from "./errors";

export const CONTRACT_V2 = "bi-ede-inference/2";
export const DEFAULT_CLASS_ORDER = ["healthy", "fungal", "mosaic_virus"] as const;
export const CLASS_LABELS: Record<string, string> = {
  healthy: "Healthy",
  fungal: "Fungal leaf disease",
  mosaic_virus: "Mosaic Virus"
};
const PROBABILITY_SUM_TOLERANCE = 1e-3;
const MAX_MEMBERS = 9;

export type Prediction = { classId: string; disease: string; confidence: number };
export type MemberOutput = { name: string; probabilities: Record<string, number> };
export type ModelInfo = {
  bundleId: string;
  /** Profile inside the bundle that produced this result (inference service v2). */
  profile?: string;
  regime?: string;
  checkpointPolicy?: string;
  seed?: number;
  inputSize?: number;
  manifestSha256?: string;
  dummy: boolean;
};
export type NormalizedInference = {
  contractVersion: string;
  classId: string;
  disease: string;
  confidence: number;
  probabilities: Record<string, number> | null;
  topPredictions: Prediction[];
  members: MemberOutput[];
  fusionMethod: string | null;
  model: ModelInfo | null;
  inferenceMs: number | null;
};

export function parseClassOrder(value: string | undefined): string[] {
  const order = (value || DEFAULT_CLASS_ORDER.join(","))
    .split(",").map(s => s.trim()).filter(Boolean);
  if (order.length < 2 || new Set(order).size !== order.length || order.some(id => !/^[a-z0-9_]{1,40}$/.test(id))) {
    throw new Error("CLASS_ORDER must be a comma-separated list of unique lowercase class IDs");
  }
  return order;
}

const invalid = (detail: string) =>
  new ApiError(502, "INVALID_INFERENCE_RESPONSE", `The AI model service returned an invalid response (${detail}).`);

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function probabilityVector(raw: unknown, classOrder: string[], where: string): Record<string, number> {
  if (!Array.isArray(raw) || raw.length !== classOrder.length) throw invalid(`${where}: expected ${classOrder.length} probabilities`);
  if (!raw.every(isProbability)) throw invalid(`${where}: probabilities must be finite numbers in [0, 1]`);
  const sum = (raw as number[]).reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) throw invalid(`${where}: probabilities must sum to 1 (got ${sum.toFixed(4)})`);
  return Object.fromEntries(classOrder.map((id, i) => [id, (raw as number[])[i]]));
}

function shortString(value: unknown, max = 120): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function rank(probabilities: Record<string, number>, classOrder: string[]): Prediction[] {
  // Stable ranking: ties resolved by canonical class order (matches numpy argmax).
  return classOrder
    .map((classId, index) => ({ classId, index, confidence: probabilities[classId] }))
    .sort((a, b) => b.confidence - a.confidence || a.index - b.index)
    .map(({ classId, confidence }) => ({ classId, disease: CLASS_LABELS[classId] || classId, confidence }));
}

export function normalizeInference(raw: unknown, classOrder: string[]): NormalizedInference {
  if (!raw || typeof raw !== "object") throw invalid("body is not a JSON object");
  const body = raw as Record<string, unknown>;

  if (body.contractVersion === CONTRACT_V2) {
    if (!Array.isArray(body.classOrder) || body.classOrder.join(",") !== classOrder.join(",")) {
      throw invalid(`classOrder must be exactly [${classOrder.join(", ")}]`);
    }
    const probabilities = probabilityVector(body.probabilities, classOrder, "probabilities");
    const membersRaw = Array.isArray(body.members) ? body.members : [];
    if (membersRaw.length > MAX_MEMBERS) throw invalid("too many ensemble members");
    const members = membersRaw.map((m, i) => {
      const member = (m || {}) as Record<string, unknown>;
      const name = shortString(member.name, 60);
      if (!name) throw invalid(`members[${i}].name missing`);
      return { name, probabilities: probabilityVector(member.probabilities, classOrder, `members[${i}]`) };
    });
    const fusion = (body.fusion || {}) as Record<string, unknown>;
    const modelRaw = (body.model || {}) as Record<string, unknown>;
    const bundleId = shortString(modelRaw.bundleId, 160);
    const model: ModelInfo | null = bundleId ? {
      bundleId,
      profile: shortString(modelRaw.profile, 40) || shortString(fusion.profile, 40),
      regime: shortString(modelRaw.regime, 20),
      checkpointPolicy: shortString(modelRaw.checkpointPolicy, 40),
      seed: Number.isInteger(modelRaw.seed) ? Number(modelRaw.seed) : undefined,
      inputSize: Number.isInteger(modelRaw.inputSize) ? Number(modelRaw.inputSize) : undefined,
      manifestSha256: typeof modelRaw.manifestSha256 === "string" && /^[a-f0-9]{64}$/.test(modelRaw.manifestSha256) ? modelRaw.manifestSha256 : undefined,
      dummy: modelRaw.dummy === true
    } : null;
    const ranked = rank(probabilities, classOrder);
    const timing = Number(body.timingMs);
    return {
      contractVersion: CONTRACT_V2,
      classId: ranked[0].classId,
      disease: ranked[0].disease,
      confidence: ranked[0].confidence,
      probabilities,
      topPredictions: ranked,
      members,
      fusionMethod: shortString(fusion.method, 60) || null,
      model,
      inferenceMs: Number.isFinite(timing) && timing >= 0 ? Math.round(timing) : null
    };
  }

  // Legacy v1 response. Only canonical class IDs are accepted.
  const source = Array.isArray(body.topPredictions) ? body.topPredictions : [body];
  const predictions = source.slice(0, classOrder.length).map(item => {
    const p = (item || {}) as Record<string, unknown>;
    const classId = String(p.classId ?? p.class_id ?? "");
    return { classId, disease: CLASS_LABELS[classId] || classId, confidence: Number(p.confidence) };
  });
  if (!predictions.length) throw invalid("no predictions");
  for (const p of predictions) {
    if (!classOrder.includes(p.classId)) throw invalid(`unknown class "${p.classId.slice(0, 40)}"`);
    if (!isProbability(p.confidence)) throw invalid("confidence must be in [0, 1]");
  }
  predictions.sort((a, b) => b.confidence - a.confidence);
  return {
    contractVersion: "legacy/1",
    classId: predictions[0].classId,
    disease: predictions[0].disease,
    confidence: predictions[0].confidence,
    probabilities: null,
    topPredictions: predictions,
    members: [],
    fusionMethod: null,
    model: null,
    inferenceMs: null
  };
}
