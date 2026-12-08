import { createRemoteJWKSet, jwtVerify } from "jose";
import { ApiError } from "./errors";
import { CONTRACT_V2, parseClassOrder, type NormalizedInference } from "./contract";
import { ALLOWED_IMAGE_TYPES, bytesToBase64, hasExpectedSignature, isOwnedLeafImagePath, sha256Hex } from "./image";
import {
  createFirestoreDocument, deleteFirestoreDocument, downloadStorageObject, FsInt, getFirestoreStrings, googleConfigured,
  type GoogleEnv
} from "./google";
import { explain, predict, type InferenceEnv, type Target } from "./inference";
import {
  activeModelCard, adminActivateModel, adminCreateModel, adminDeleteModel, adminInstallPresets, adminListModels,
  adminTestModel, adminUpdateModel, listPublicModels, requireActiveTarget, resolveActive, targetForModel
} from "./models";
import { ENVIRONMENT_MODEL_ID } from "./registry";
import { adminGrant, adminListAdmins, adminRevoke } from "./admins";
import { adminInsights, saveScanFeedback } from "./insights";

interface RateLimiter { limit(options: { key: string }): Promise<{ success: boolean }> }

export interface Env extends GoogleEnv, InferenceEnv {
  ALLOWED_ORIGINS?: string;
  MAX_IMAGE_BYTES?: string;
  CLASS_ORDER?: string;
  ENVIRONMENT?: string;
  /** "firebase" = photos in Firebase Storage (needs the Blaze plan); "none" = photo sent directly, never stored. */
  IMAGE_STORAGE?: string;
  /** Optional Cloudflare rate-limit binding (see wrangler.toml). */
  SCAN_RATE_LIMITER?: RateLimiter;
}

// Only the default handler and functions may be exported from the Worker entry module.
const API_VERSION = "2.0.0";
/** EggplantCare release; `laptop.py deploy` checks it after publishing. */
const RELEASE = "9.4.0";
const MAX_DEFAULT = 8 * 1024 * 1024;
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers
    }
  });

type User = { uid: string; admin: boolean; email: string };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
    const cors: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };
    if (allowed.includes(origin)) cors["Access-Control-Allow-Origin"] = origin;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    try {
      if (path === "/" && method === "GET") {
        return json({ service: "eggplantcare-api", version: API_VERSION, release: RELEASE, docs: "/api/health" }, 200, cors);
      }
      if (path === "/api/health" && method === "GET") return json(await health(env), 200, cors);
      if (path === "/api/model" && method === "GET") {
        return json(await activeModelCard(env), 200, { ...cors, "Cache-Control": "public, max-age=30" });
      }
      if (path === "/api/models" && method === "GET") {
        return json(await listPublicModels(env), 200, { ...cors, "Cache-Control": "public, max-age=30" });
      }
      if (path === "/api/scans" && method === "POST") return json(await createScan(request, env), 200, cors);

      const explainMatch = path.match(/^\/api\/scans\/([A-Za-z0-9_-]{1,64})\/explain$/);
      if (explainMatch && method === "POST") return json(await explainScan(request, env, explainMatch[1]), 200, cors);
      const feedbackMatch = path.match(/^\/api\/scans\/([A-Za-z0-9_-]{1,64})\/feedback$/);
      if (feedbackMatch && method === "POST") return json(await scanFeedback(request, env, feedbackMatch[1]), 200, cors);
      const scanMatch = path.match(/^\/api\/scans\/([A-Za-z0-9_-]{1,64})$/);
      if (scanMatch && method === "DELETE") return json(await deleteScan(request, env, scanMatch[1]), 200, cors);
      if (path === "/api/scans" && method === "GET") {
        return json({ code: "USE_FIREBASE_HISTORY", message: "Scan history is loaded securely from Firestore by the frontend." }, 501, cors);
      }

      if (path.startsWith("/api/admin/")) return json(await adminRoute(request, env, path, method), 200, cors);
      return json({ code: "NOT_FOUND", message: "Route not found." }, 404, cors);
    } catch (error) {
      if (error instanceof ApiError) return json({ code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }, error.status, cors);
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        return json({ code: "INFERENCE_TIMEOUT", message: "The AI model took too long to respond. Please try again." }, 504, cors);
      }
      console.error("Unhandled API error", error);
      return json({ code: "INTERNAL_ERROR", message: "An unexpected server error occurred." }, 500, cors);
    }
  }
};

async function health(env: Env) {
  const active = await resolveActive(env);
  return {
    ok: true,
    service: "eggplantcare-api",
    version: API_VERSION,
    release: RELEASE,
    aiConfigured: Boolean(active.target),
    modelSource: active.target?.source ?? null,
    activeModelId: active.target?.modelId ?? null,
    registry: active.registry,
    databaseConfigured: googleConfigured(env),
    storageConfigured: Boolean(env.FIREBASE_STORAGE_BUCKET && !env.FIREBASE_STORAGE_BUCKET.startsWith("replace-with") && googleConfigured(env)),
    imageStorage: imageStorageMode(env),
    rateLimited: Boolean(env.SCAN_RATE_LIMITER),
    classOrder: parseClassOrder(env.CLASS_ORDER),
    contractVersion: CONTRACT_V2,
    environment: env.ENVIRONMENT || "production"
  };
}

async function adminRoute(request: Request, env: Env, path: string, method: string) {
  const user = await authenticate(request, env);
  if (!user) throw new ApiError(401, "UNAUTHORIZED", "Please sign in.");
  if (!user.admin) throw new ApiError(403, "FORBIDDEN", "Administrator permission is required.");

  if (path === "/api/admin/admins" && method === "GET") return adminListAdmins(env, user);
  if (path === "/api/admin/admins" && method === "POST") return adminGrant(request, env, user);
  const adminMatch = path.match(/^\/api\/admin\/admins\/([A-Za-z0-9_-]{1,128})$/);
  if (adminMatch && method === "DELETE") return adminRevoke(env, user, adminMatch[1]);
  if (path === "/api/admin/insights" && method === "GET") return adminInsights(env, new URL(request.url), parseClassOrder(env.CLASS_ORDER));
  if (path === "/api/admin/models" && method === "GET") return adminListModels(env);
  if (path === "/api/admin/models" && method === "POST") return adminCreateModel(request, env, user);
  if (path === "/api/admin/models/presets" && method === "POST") return adminInstallPresets(env, user);
  const m = path.match(/^\/api\/admin\/models\/([a-z0-9-]{3,64})(?:\/(test|activate))?$/);
  if (m) {
    const [, id, action] = m;
    if (!action && method === "PATCH") return adminUpdateModel(request, env, user, id);
    if (!action && method === "DELETE") return adminDeleteModel(env, user, id);
    if (action === "test" && method === "POST") return adminTestModel(env, id);
    if (action === "activate" && method === "POST") return adminActivateModel(request, env, user, id);
  }
  throw new ApiError(404, "NOT_FOUND", "Admin route not found.");
}

function maxImageBytes(env: Env) {
  const configured = Number(env.MAX_IMAGE_BYTES || MAX_DEFAULT);
  return Number.isFinite(configured) && configured > 0 ? Math.max(1024, Math.min(configured, 20 * 1024 * 1024)) : MAX_DEFAULT;
}

/** Where scan photos live. Default: Firebase Storage when a bucket is configured, otherwise direct upload. */
function imageStorageMode(env: Env): "firebase" | "none" {
  const explicit = (env.IMAGE_STORAGE || "").trim().toLowerCase();
  if (explicit === "firebase" || explicit === "none") return explicit;
  return env.FIREBASE_STORAGE_BUCKET && !env.FIREBASE_STORAGE_BUCKET.startsWith("replace-with") ? "firebase" : "none";
}

const MAX_THUMBNAIL_CHARS = 90_000;
const UPLOAD_ID = /^[A-Za-z0-9-]{8,64}$/;

function base64ToBytes(value: string): Uint8Array {
  let binary: string;
  try { binary = atob(value); } catch { throw new ApiError(400, "INVALID_IMAGE", "imageBase64 is not valid base64."); }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Reads a JSON body of at most `limit` characters. */
async function readBody<T>(request: Request, limit: number): Promise<T> {
  if (Number(request.headers.get("Content-Length") || 0) > limit) {
    throw new ApiError(413, "REQUEST_TOO_LARGE", limit <= 4096 ? "Send only the uploaded image path, not the image data." : "The image is too large.");
  }
  if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
    throw new ApiError(415, "INVALID_CONTENT_TYPE", "Send the request as application/json.");
  }
  const text = await request.text();
  if (text.length > limit) throw new ApiError(413, "REQUEST_TOO_LARGE", limit <= 4096 ? "Send only the uploaded image path, not the image data." : "The image is too large.");
  try { return JSON.parse(text) as T; }
  catch { throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON."); }
}

/** Image bytes sent directly in the request (direct-upload mode), checked like a stored file. */
function directImage(body: { imageBase64?: unknown; mimeType?: unknown }, env: Env) {
  if (typeof body.imageBase64 !== "string" || typeof body.mimeType !== "string") {
    throw new ApiError(400, "INVALID_IMAGE", "imageBase64 and mimeType are required.");
  }
  if (!(ALLOWED_IMAGE_TYPES as readonly string[]).includes(body.mimeType)) {
    throw new ApiError(415, "UNSUPPORTED_IMAGE", "Only JPEG, PNG and WebP images are supported.");
  }
  const bytes = base64ToBytes(body.imageBase64);
  if (!bytes.byteLength || bytes.byteLength > maxImageBytes(env)) throw new ApiError(413, "IMAGE_TOO_LARGE", "Image must be non-empty and within the size limit.");
  return { bytes, contentType: body.mimeType };
}

/** Optional small JPEG preview made by the browser (display only, never analyzed). */
function cleanThumbnail(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  if (raw.length > MAX_THUMBNAIL_CHARS || !raw.startsWith("data:image/jpeg;base64,")) return null;
  const bytes = (() => { try { return base64ToBytes(raw.slice(23)); } catch { return null; } })();
  return bytes && hasExpectedSignature(bytes, "image/jpeg") ? raw : null;
}

async function createScan(request: Request, env: Env) {
  const user = await authenticate(request, env);
  if (!user) throw new ApiError(401, "UNAUTHORIZED", "Please sign in to analyze a leaf.");

  if (env.SCAN_RATE_LIMITER) {
    const { success } = await env.SCAN_RATE_LIMITER.limit({ key: user.uid });
    if (!success) throw new ApiError(429, "RATE_LIMITED", "Too many scans in a short time. Please wait a minute and try again.");
  }

  const mode = imageStorageMode(env);
  const maxBody = mode === "firebase" ? 4096 : Math.ceil(maxImageBytes(env) * 1.38) + MAX_THUMBNAIL_CHARS + 4096;
  const body = await readBody<{ imagePath?: unknown; imageBase64?: unknown; mimeType?: unknown; uploadId?: unknown; thumbnail?: unknown }>(request, maxBody);

  let imagePath: string | null = null;
  let idSource: string;
  if (mode === "firebase") {
    if (!isOwnedLeafImagePath(body.imagePath, user.uid)) {
      throw new ApiError(400, "INVALID_IMAGE_PATH", "Image path is not owned by the signed-in account.");
    }
    imagePath = body.imagePath;
    idSource = `${user.uid}/${imagePath}`;
  } else {
    if (typeof body.uploadId !== "string" || !UPLOAD_ID.test(body.uploadId)) throw new ApiError(400, "INVALID_UPLOAD_ID", "uploadId is required.");
    idSource = `${user.uid}/upload/${body.uploadId}`;
  }
  const target = await requireActiveTarget(env);
  const classOrder = parseClassOrder(env.CLASS_ORDER);

  const { bytes, contentType } = imagePath ? await downloadStorageObject(env, imagePath, maxImageBytes(env)) : directImage(body, env);
  if (!(ALLOWED_IMAGE_TYPES as readonly string[]).includes(contentType)) {
    throw new ApiError(415, "UNSUPPORTED_IMAGE", "Only JPEG, PNG and WebP images are supported.");
  }
  if (!hasExpectedSignature(bytes, contentType)) {
    throw new ApiError(415, "IMAGE_MIME_MISMATCH", "The file content does not match its image type.");
  }
  const [imageSha256, scanId] = await Promise.all([
    sha256Hex(bytes),
    // Deterministic ID: retrying the same upload cannot create duplicate records.
    sha256Hex(idSource).then(h => h.slice(0, 32))
  ]);

  const inference = await predict(target, bytesToBase64(bytes), contentType, env, classOrder);
  const createdAt = new Date().toISOString();
  const result = buildScanResult(scanId, inference, { createdAt, imagePath, imageSha256, target, thumbnail: imagePath ? null : cleanThumbnail(body.thumbnail) });

  await createFirestoreDocument(env, "scans", scanId, {
    ...result,
    createdAtMs: new FsInt(Date.parse(createdAt)),
    inferenceMs: result.inferenceMs === null ? null : new FsInt(result.inferenceMs),
    model: result.model ? {
      ...result.model,
      seed: result.model.seed === undefined ? undefined : new FsInt(result.model.seed),
      inputSize: result.model.inputSize === undefined ? undefined : new FsInt(result.model.inputSize)
    } : null,
    userId: user.uid
  });
  return { result };
}

/**
 * On-demand occlusion map for one of the caller's scans. Nothing is stored.
 * The map is computed by the SAME registered model that produced the scan (if it
 * still has an endpoint), on exactly the stored file.
 */
async function explainScan(request: Request, env: Env, scanId: string) {
  const user = await authenticate(request, env);
  if (!user) throw new ApiError(401, "UNAUTHORIZED", "Please sign in.");
  if (env.SCAN_RATE_LIMITER) {
    const { success } = await env.SCAN_RATE_LIMITER.limit({ key: user.uid });
    if (!success) throw new ApiError(429, "RATE_LIMITED", "Too many requests in a short time. Please wait a minute and try again.");
  }
  const classOrder = parseClassOrder(env.CLASS_ORDER);
  const record = await getFirestoreStrings(env, "scans", scanId);
  if (!record || record.userId !== user.uid) {
    throw new ApiError(404, "SCAN_NOT_FOUND", "This scan was not found in your history.");
  }
  const stored = isOwnedLeafImagePath(record.imagePath, user.uid);
  // Without a stored photo the browser sends the same file again; its SHA-256 must match the scan.
  const resent = stored ? null : directImage(await readBody<{ imageBase64?: unknown; mimeType?: unknown }>(request, Math.ceil(maxImageBytes(env) * 1.38) + 4096).catch(e => {
    if (e instanceof ApiError && e.code === "INVALID_CONTENT_TYPE") throw new ApiError(409, "IMAGE_NOT_STORED", "This photo was not stored. Analyze it again to see the map.");
    throw e;
  }), env);
  if (resent && (await sha256Hex(resent.bytes)) !== record.imageSha256) {
    throw new ApiError(409, "IMAGE_MISMATCH", "This is not the photo that was analyzed for this scan.");
  }
  let target: Target | null;
  if (record.modelId && record.modelId !== ENVIRONMENT_MODEL_ID) {
    target = await targetForModel(env, record.modelId);
    if (!target) throw new ApiError(409, "MODEL_UNAVAILABLE", "The model that produced this scan is no longer available, so its map cannot be computed.");
  } else {
    target = await requireActiveTarget(env);
  }
  const { bytes, contentType } = resent || await downloadStorageObject(env, record.imagePath, maxImageBytes(env));
  if (!hasExpectedSignature(bytes, contentType)) throw new ApiError(415, "IMAGE_MIME_MISMATCH", "The file content does not match its image type.");
  const targetClass = classOrder.includes(record.classId) ? record.classId : undefined;
  const raw = await explain(target, bytesToBase64(bytes), contentType, targetClass, env);
  return { explanation: normalizeExplanation(raw, classOrder) };
}

export function normalizeExplanation(raw: unknown, classOrder: string[]) {
  const bad = () => new ApiError(502, "INVALID_INFERENCE_RESPONSE", "The model service returned an invalid explanation.");
  const body = (raw || {}) as Record<string, unknown>;
  if (body.method !== "occlusion" || !Number.isInteger(body.grid) || typeof body.targetClass !== "string" || !classOrder.includes(body.targetClass)) throw bad();
  if (!Array.isArray(body.cells) || body.cells.length > 100) throw bad();
  const unit = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1.0001;
  const cells = body.cells.map(c => {
    const cell = (c || {}) as Record<string, unknown>;
    if (![cell.x, cell.y, cell.w, cell.h].every(unit) || typeof cell.drop !== "number" || !Number.isFinite(cell.drop) || Math.abs(cell.drop) > 1) throw bad();
    return { x: cell.x as number, y: cell.y as number, w: cell.w as number, h: cell.h as number, drop: cell.drop as number };
  });
  const base = Number(body.baseProbability);
  return {
    method: "occlusion" as const,
    grid: body.grid as number,
    targetClass: body.targetClass,
    baseProbability: Number.isFinite(base) ? base : null,
    cells,
    dummy: body.dummy === true,
    timingMs: Number.isFinite(Number(body.timingMs)) ? Math.round(Number(body.timingMs)) : null
  };
}

/**
 * Deletes the caller's own scan record. The browser then deletes the image itself
 * (Storage rules allow the owner to delete), so the Worker keeps read-only Storage access.
 */
/** The signed-in owner says whether the prediction was right (stored on the scan as `feedback`). */
async function scanFeedback(request: Request, env: Env, scanId: string) {
  const user = await authenticate(request, env);
  if (!user) throw new ApiError(401, "UNAUTHORIZED", "Please sign in.");
  if (env.SCAN_RATE_LIMITER) {
    const { success } = await env.SCAN_RATE_LIMITER.limit({ key: `feedback:${user.uid}` });
    if (!success) throw new ApiError(429, "RATE_LIMITED", "Too many requests in a short time. Please wait a minute and try again.");
  }
  return saveScanFeedback(env, user.uid, scanId, request, parseClassOrder(env.CLASS_ORDER));
}

async function deleteScan(request: Request, env: Env, scanId: string) {
  const user = await authenticate(request, env);
  if (!user) throw new ApiError(401, "UNAUTHORIZED", "Please sign in.");
  const record = await getFirestoreStrings(env, "scans", scanId);
  // Same response for "missing" and "someone else's" so IDs cannot be probed.
  if (!record || record.userId !== user.uid) throw new ApiError(404, "SCAN_NOT_FOUND", "This scan was not found in your history.");
  await deleteFirestoreDocument(env, "scans", scanId);
  const imagePath = isOwnedLeafImagePath(record.imagePath, user.uid) ? record.imagePath : null;
  return { deleted: true, imagePath };
}

export function buildScanResult(
  id: string,
  inference: NormalizedInference,
  extra: { createdAt: string; imagePath: string | null; imageSha256: string; target?: Target; thumbnail?: string | null }
) {
  const entry = extra.target?.entry;
  return {
    id,
    classId: inference.classId,
    disease: inference.disease,
    confidence: inference.confidence,
    topPredictions: inference.topPredictions,
    probabilities: inference.probabilities,
    members: inference.members,
    fusionMethod: inference.fusionMethod,
    model: inference.model,
    /** Which registered model produced the result ("environment-default" without a registry). */
    modelId: extra.target?.modelId ?? ENVIRONMENT_MODEL_ID,
    registryModel: entry ? { id: entry.id, name: entry.name, version: entry.version, profile: entry.profile } : null,
    contractVersion: inference.contractVersion,
    inferenceMs: inference.inferenceMs,
    createdAt: extra.createdAt,
    imagePath: extra.imagePath,
    /** Small browser-made preview, only in direct-upload mode (the photo itself is not stored). */
    thumbnail: extra.thumbnail ?? null,
    imageSha256: extra.imageSha256,
    status: "completed" as const
  };
}

const firebaseJwks = createRemoteJWKSet(new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"));
async function authenticate(request: Request, env: Env): Promise<User | null> {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || !env.FIREBASE_PROJECT_ID) return null;
  try {
    const { payload } = await jwtVerify(token, firebaseJwks, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID
    });
    if (typeof payload.sub !== "string" || !payload.sub) return null;
    return { uid: payload.sub, admin: payload.admin === true, email: typeof payload.email === "string" ? payload.email : "" };
  } catch { return null; }
}
