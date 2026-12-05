/**
 * End-to-end tests of the scan routes with every external service faked:
 * Firebase token verification, Google OAuth, Cloud Storage, Firestore, inference.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeGoogle, JPEG, makePrivateKeyPem, v2Response } from "./fakeGoogle";

vi.mock("jose", async importOriginal => {
  const actual = await importOriginal<typeof import("jose")>();
  return {
    ...actual,
    createRemoteJWKSet: () => (() => undefined),
    jwtVerify: async (token: string) => {
      if (token === "good-token") return { payload: { sub: "user-1", email: "grower@example.com" } };
      if (token === "admin-token") return { payload: { sub: "admin-1", admin: true, email: "admin@example.com" } };
      throw new Error("bad token");
    }
  };
});

const worker = (await import("../src/index")).default;
const { invalidateModelCaches } = await import("../src/models");
let privateKeyPem = "";
let g: FakeGoogle;
let inferenceBody: any;

beforeAll(async () => { privateKeyPem = await makePrivateKeyPem(); });

export const env = () => ({
  FIREBASE_PROJECT_ID: "demo-project",
  FIREBASE_STORAGE_BUCKET: "demo-project.firebasestorage.app",
  FIREBASE_CLIENT_EMAIL: "worker@demo-project.iam.gserviceaccount.com",
  FIREBASE_PRIVATE_KEY: privateKeyPem,
  AI_INFERENCE_URL: "https://infer.example/predict",
  AI_INFERENCE_TOKEN: "infer-secret",
  ALLOWED_ORIGINS: "http://localhost:5173"
});

beforeEach(() => {
  invalidateModelCaches();
  g = new FakeGoogle();
  for (const p of ["leaf-images/user-1/abc-leaf.jpg", "leaf-images/user-1/a.jpg"]) g.storage.set(p, { bytes: JPEG, contentType: "image/jpeg", generation: "7" });
  inferenceBody = { ...v2Response(), model: { bundleId: "test-bundle", seed: 42, inputSize: 224, dummy: true } };
  g.inference = (url) => url === "https://infer.example/predict" ? Response.json(inferenceBody) : new Response("unexpected", { status: 500 });
  vi.stubGlobal("fetch", g.fetch);
});

const post = (body: unknown, token = "good-token") => new Request("https://api.example/api/scans", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Origin: "http://localhost:5173" },
  body: JSON.stringify(body)
});

describe("POST /api/scans (no registry: environment model)", () => {
  it("analyzes the stored image and writes a traceable record", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/abc-leaf.jpg" }), env());
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    const { result } = await res.json() as any;
    expect(result.classId).toBe("mosaic_virus");
    expect(result.disease).toBe("Mosaic Virus");
    expect(result.imageSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.id).toMatch(/^[a-f0-9]{32}$/);
    expect(result.modelId).toBe("environment-default");
    expect(result.registryModel).toBeNull();
    // Inference received the exact stored bytes, with the token in both headers.
    const inferCall = g.calls.find(c => c.url === "https://infer.example/predict")!;
    expect(JSON.parse(String(inferCall.init!.body)).imageBase64).toBe(Buffer.from(JPEG).toString("base64"));
    const headers = inferCall.init!.headers as Record<string, string>;
    expect(headers["X-Inference-Token"]).toBe("infer-secret");
    expect(headers.Authorization).toBe("Bearer infer-secret");
    // Download pinned to generation.
    expect(g.calls.some(c => c.url.includes("alt=media&generation=7"))).toBe(true);
    // Firestore record typing.
    const stored = g.docs.get(`scans/${result.id}`)!;
    expect(stored.userId).toEqual({ stringValue: "user-1" });
    expect(stored.modelId).toEqual({ stringValue: "environment-default" });
    expect(stored.createdAtMs.integerValue).toMatch(/^\d+$/);
    expect(stored.model.mapValue.fields.seed).toEqual({ integerValue: "42" });
    expect(stored.probabilities.mapValue.fields.mosaic_virus).toEqual({ doubleValue: 0.6 });
  });

  it("rejects missing auth", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }, "bad"), env());
    expect(res.status).toBe(401);
  });

  it("rejects another user's image path", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-2/a.jpg" }), env());
    expect(res.status).toBe(400);
    expect(g.calls).toHaveLength(0);
  });

  it("returns 503 when no model is configured", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), { ...env(), AI_INFERENCE_URL: undefined });
    expect(res.status).toBe(503);
    expect((await res.json() as any).code).toBe("AI_NOT_CONFIGURED");
  });

  it("refuses to save an out-of-study class", async () => {
    inferenceBody = { classId: "early_blight", disease: "Early blight", confidence: 0.94 };
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(res.status).toBe(502);
    expect(g.list("scans")).toHaveLength(0);
  });

  it("rejects bodies that still contain base64 image data", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg", imageBase64: "x".repeat(5000) }), env());
    expect(res.status).toBe(413);
  });

  it("applies the optional rate limiter", async () => {
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), {
      ...env(), SCAN_RATE_LIMITER: { limit: async () => ({ success: false }) }
    });
    expect(res.status).toBe(429);
  });

  it("does not create duplicates for the same upload", async () => {
    expect((await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env())).status).toBe(200);
    const again = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(again.status).toBe(409);
    expect((await again.json() as any).code).toBe("SCAN_ALREADY_SAVED");
  });
});

describe("POST /api/scans with the model registry", () => {
  const registerActive = (over: Record<string, unknown> = {}) => {
    g.put("settings", "inference", { activeModelId: "bi-ede-t3-convnext" });
    g.put("models", "bi-ede-t3-convnext", {
      name: "BI-EDE T3 ConvNeXt-Tiny", version: "1.0.0", status: "active", members: ["convnext_tiny"], fusionMethod: "single_model",
      profile: "t3_convnext", endpointMode: "default", classOrder: ["healthy", "fungal", "mosaic_virus"], ...over
    });
  };

  it("uses the active model's profile and records which model answered", async () => {
    registerActive();
    inferenceBody = v2Response({}, "t3_convnext", ["convnext_tiny"]);
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(res.status).toBe(200);
    const { result } = await res.json() as any;
    const sent = JSON.parse(String(g.calls.find(c => c.url === "https://infer.example/predict")!.init!.body));
    expect(sent.profile).toBe("t3_convnext");
    expect(result.modelId).toBe("bi-ede-t3-convnext");
    expect(result.registryModel).toEqual({ id: "bi-ede-t3-convnext", name: "BI-EDE T3 ConvNeXt-Tiny", version: "1.0.0", profile: "t3_convnext" });
    expect(result.model.profile).toBe("t3_convnext");
    expect(result.members).toHaveLength(1);
  });

  it("rejects a service that ignores the requested profile", async () => {
    registerActive();
    inferenceBody = v2Response({}, "t3_uniform");
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(res.status).toBe(502);
    expect((await res.json() as any).code).toBe("MODEL_PROFILE_MISMATCH");
    expect(g.list("scans")).toHaveLength(0);
  });

  it("uses a custom endpoint with its own token and HF token", async () => {
    registerActive({ endpointMode: "custom", profile: null });
    g.put("modelSecrets", "bi-ede-t3-convnext", { predictUrl: "https://other.hf.space/predict", token: "custom-token", hfToken: "hf_abc" });
    g.inference = (url) => url === "https://other.hf.space/predict" ? Response.json(v2Response()) : new Response("x", { status: 500 });
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(res.status).toBe(200);
    const call = g.calls.find(c => c.url === "https://other.hf.space/predict")!;
    const headers = call.init!.headers as Record<string, string>;
    expect(headers["X-Inference-Token"]).toBe("custom-token");
    expect(headers.Authorization).toBe("Bearer hf_abc");
  });

  it("refuses to guess when the registry cannot be read", async () => {
    g.firestoreDown = true;
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), env());
    expect(res.status).toBe(503);
    expect((await res.json() as any).code).toBe("MODEL_REGISTRY_UNAVAILABLE");
  });

  it("reports an active model without an endpoint as not configured", async () => {
    registerActive();
    const res = await worker.fetch(post({ imagePath: "leaf-images/user-1/a.jpg" }), { ...env(), AI_INFERENCE_URL: undefined });
    expect(res.status).toBe(503);
    expect((await res.json() as any).code).toBe("AI_NOT_CONFIGURED");
  });
});

describe("GET /api/health", () => {
  it("reports configuration without secrets", async () => {
    const res = await worker.fetch(new Request("https://api.example/api/health"), env());
    const body = await res.json() as any;
    expect(body).toMatchObject({ ok: true, aiConfigured: true, databaseConfigured: true, storageConfigured: true, registry: "empty", modelSource: "environment", classOrder: ["healthy", "fungal", "mosaic_virus"] });
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(body)).not.toContain("infer-secret");
  });
  it("still answers when Firestore is down", async () => {
    g.firestoreDown = true;
    const body = await (await worker.fetch(new Request("https://api.example/api/health"), env())).json() as any;
    expect(body.ok).toBe(true);
    expect(body.registry).toBe("unavailable");
  });
});

describe("DELETE /api/scans/:id", () => {
  const del = (id: string, token = "good-token") => new Request(`https://api.example/api/scans/${id}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${token}` }
  });

  it("deletes the caller's own scan and returns the image path", async () => {
    g.put("scans", "abc123", { userId: "user-1", imagePath: "leaf-images/user-1/a.jpg" });
    const res = await worker.fetch(del("abc123"), env());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, imagePath: "leaf-images/user-1/a.jpg" });
    expect(g.calls.some(c => c.init?.method === "DELETE" && c.url.includes("currentDocument.exists=true"))).toBe(true);
    expect(g.get("scans", "abc123")).toBeNull();
  });

  it("returns 404 for another user's scan and does not delete it", async () => {
    g.put("scans", "abc123", { userId: "user-2", imagePath: "leaf-images/user-2/a.jpg" });
    const res = await worker.fetch(del("abc123"), env());
    expect(res.status).toBe(404);
    expect(g.calls.some(c => c.init?.method === "DELETE")).toBe(false);
  });

  it("returns 404 for a missing scan", async () => {
    expect((await worker.fetch(del("missing"), env())).status).toBe(404);
  });

  it("requires sign-in and a safe ID", async () => {
    expect((await worker.fetch(del("abc", "bad"), env())).status).toBe(401);
    expect((await worker.fetch(del("../users"), env())).status).toBe(404);
  });
});

describe("POST /api/scans/:id/explain", () => {
  const explainBody = {
    method: "occlusion", grid: 7, targetClass: "mosaic_virus", baseProbability: 0.6, dummy: true, timingMs: 120.4,
    cells: [{ x: 0, y: 0, w: 0.5, h: 0.5, drop: 0.12 }, { x: 0.5, y: 0.5, w: 0.5, h: 0.5, drop: -0.02 }]
  };
  let explainResponse: unknown;
  beforeEach(() => {
    explainResponse = explainBody;
    g.inference = (url) => url.endsWith("/explain") ? Response.json(explainResponse) : new Response("unexpected", { status: 500 });
  });
  const req = (id = "abc", token = "good-token") => new Request(`https://api.example/api/scans/${id}/explain`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const owned = { userId: "user-1", imagePath: "leaf-images/user-1/a.jpg", classId: "mosaic_virus" };

  it("returns a validated map for the owner's scan, targeting the saved class", async () => {
    g.put("scans", "abc", owned);
    const res = await worker.fetch(req(), env());
    expect(res.status).toBe(200);
    const { explanation } = await res.json() as any;
    expect(explanation.cells).toHaveLength(2);
    expect(explanation.targetClass).toBe("mosaic_virus");
    const sent = JSON.parse(String(g.calls.find(c => c.url === "https://infer.example/explain")!.init!.body));
    expect(sent.targetClass).toBe("mosaic_virus");
    expect(sent.imageBase64).toBe(Buffer.from(JPEG).toString("base64"));
  });

  it("uses the model that produced the scan, not the currently active one", async () => {
    g.put("scans", "abc", { ...owned, modelId: "bi-ede-t3-convnext" });
    g.put("models", "bi-ede-t3-convnext", { name: "ConvNeXt", status: "standby", members: ["convnext_tiny"], profile: "t3_convnext", endpointMode: "default" });
    g.put("settings", "inference", { activeModelId: "bi-ede-t3-uniform" });
    expect((await worker.fetch(req(), env())).status).toBe(200);
    const sent = JSON.parse(String(g.calls.find(c => c.url === "https://infer.example/explain")!.init!.body));
    expect(sent.profile).toBe("t3_convnext");
  });

  it("explains why a map is unavailable when the scan's model was deleted", async () => {
    g.put("scans", "abc", { ...owned, modelId: "deleted-model" });
    const res = await worker.fetch(req(), env());
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe("MODEL_UNAVAILABLE");
  });

  it("hides other users' scans", async () => {
    g.put("scans", "abc", { ...owned, userId: "user-2" });
    expect((await worker.fetch(req(), env())).status).toBe(404);
    expect(g.calls.some(c => c.url.includes("/explain"))).toBe(false);
  });

  it("rejects malformed maps", async () => {
    g.put("scans", "abc", owned);
    explainResponse = { ...explainBody, cells: [{ x: 2, y: 0, w: 0.5, h: 0.5, drop: 0.1 }] };
    expect((await worker.fetch(req(), env())).status).toBe(502);
    explainResponse = { ...explainBody, targetClass: "white_mold" };
    expect((await worker.fetch(req(), env())).status).toBe(502);
  });
});

describe("direct-upload mode (no Firebase Storage / Spark plan)", () => {
  const direct = () => ({ ...env(), IMAGE_STORAGE: "none" });
  const b64 = Buffer.from(JPEG).toString("base64");
  const thumb = `data:image/jpeg;base64,${b64}`;
  const scan = (body: unknown) => worker.fetch(post(body), direct());

  it("analyzes the sent bytes, stores no path and keeps a small thumbnail", async () => {
    const res = await scan({ imageBase64: b64, mimeType: "image/jpeg", uploadId: "11111111-aaaa", thumbnail: thumb });
    expect(res.status).toBe(200);
    const { result } = await res.json() as any;
    expect(result.imagePath).toBeNull();
    expect(result.thumbnail).toBe(thumb);
    expect(g.calls.some(c => c.url.includes("storage.googleapis.com"))).toBe(false);
    const sent = JSON.parse(String(g.calls.find(c => c.url === "https://infer.example/predict")!.init!.body));
    expect(sent.imageBase64).toBe(b64);
    // same uploadId again = retry → no duplicate
    expect((await scan({ imageBase64: b64, mimeType: "image/jpeg", uploadId: "11111111-aaaa" })).status).toBe(409);
    const health = await (await worker.fetch(new Request("https://api.example/api/health"), direct())).json() as any;
    expect(health.imageStorage).toBe("none");
  });

  it("drops a thumbnail that is not a small JPEG and rejects fake images", async () => {
    const res = await scan({ imageBase64: b64, mimeType: "image/jpeg", uploadId: "22222222-bbbb", thumbnail: "data:text/html;base64,PGgxPg==" });
    expect((await res.json() as any).result.thumbnail).toBeNull();
    const fake = Buffer.from("not an image at all").toString("base64");
    expect((await scan({ imageBase64: fake, mimeType: "image/jpeg", uploadId: "33333333-cccc" })).status).toBe(415);
    expect((await scan({ imageBase64: b64, mimeType: "image/gif", uploadId: "44444444-dddd" })).status).toBe(415);
    expect((await scan({ imageBase64: b64, mimeType: "image/jpeg" })).status).toBe(400);
  });

  it("explains only when the same photo is sent again", async () => {
    const { result } = await (await scan({ imageBase64: b64, mimeType: "image/jpeg", uploadId: "55555555-eeee" })).json() as any;
    g.inference = (url) => url.endsWith("/explain")
      ? Response.json({ method: "occlusion", grid: 7, targetClass: "mosaic_virus", baseProbability: 0.6, cells: [], dummy: true, timingMs: 5 })
      : Response.json(inferenceBody);
    const explainReq = (body?: unknown) => new Request(`https://api.example/api/scans/${result.id}/explain`, {
      method: "POST", headers: { Authorization: "Bearer good-token", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined
    });
    const none = await worker.fetch(explainReq(), direct());
    expect(none.status).toBe(409);
    expect((await none.json() as any).code).toBe("IMAGE_NOT_STORED");
    const other = Buffer.from(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 9, 9])).toString("base64");
    expect(((await (await worker.fetch(explainReq({ imageBase64: other, mimeType: "image/jpeg" }), direct())).json()) as any).code).toBe("IMAGE_MISMATCH");
    expect((await worker.fetch(explainReq({ imageBase64: b64, mimeType: "image/jpeg" }), direct())).status).toBe(200);
  });

  it("defaults to direct mode when no bucket is configured", async () => {
    const health = await (await worker.fetch(new Request("https://api.example/api/health"), { ...env(), FIREBASE_STORAGE_BUCKET: "replace-with-firebase-storage-bucket" })).json() as any;
    expect(health.imageStorage).toBe("none");
  });
});

describe("bad AI_INFERENCE_URL", () => {
  it("is reported as not configured instead of crashing", async () => {
    const bad = { ...env(), AI_INFERENCE_URL: "127.0.0.1:7860/predict" };
    const health = await (await worker.fetch(new Request("https://api.example/api/health"), bad)).json() as any;
    expect(health.aiConfigured).toBe(false);
    const model = await worker.fetch(new Request("https://api.example/api/model"), bad);
    expect(model.status).toBe(200);
    expect((await model.json() as any).configured).toBe(false);
    const quoted = { ...env(), AI_INFERENCE_URL: "  https://infer.example/predict  " };
    expect(((await (await worker.fetch(new Request("https://api.example/api/health"), quoted)).json()) as any).aiConfigured).toBe(true);
  });
});
