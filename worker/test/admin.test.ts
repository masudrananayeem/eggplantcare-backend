/** Admin model registry API: presets, create/update, test, activate, retire, delete, audit trail. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeGoogle, makePrivateKeyPem, modelInfo, v2Response } from "./fakeGoogle";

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
const { THESIS_PRESETS } = await import("../src/registry");
let pem = "";
let g: FakeGoogle;
/** profile → whether the fake service answers with it; "dummy" switches the bundle to a dummy. */
let service: { up: boolean; dummy: boolean; ignoreProfile: boolean };

beforeAll(async () => { pem = await makePrivateKeyPem(); });

const env = (over: Record<string, unknown> = {}) => ({
  FIREBASE_PROJECT_ID: "demo-project",
  FIREBASE_STORAGE_BUCKET: "demo-project.firebasestorage.app",
  FIREBASE_CLIENT_EMAIL: "worker@demo-project.iam.gserviceaccount.com",
  FIREBASE_PRIVATE_KEY: pem,
  AI_INFERENCE_URL: "https://user-bi-ede.hf.space/predict",
  AI_INFERENCE_TOKEN: "infer-secret",
  ALLOWED_ORIGINS: "http://localhost:5174",
  ...over
});

beforeEach(() => {
  invalidateModelCaches();
  g = new FakeGoogle();
  service = { up: true, dummy: false, ignoreProfile: false };
  g.inference = (url, _init, body) => {
    if (!service.up) return new Response("down", { status: 503 });
    const u = new URL(url);
    const profile = u.searchParams.get("profile") || body?.profile || "t3_uniform";
    const members = profile === "t3_convnext" ? ["convnext_tiny"] : ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"];
    if (u.pathname.endsWith("/health")) return Response.json({ ok: true });
    if (u.pathname.endsWith("/model-info")) return Response.json(modelInfo(profile, members, service.dummy));
    if (u.pathname.endsWith("/predict")) return Response.json(v2Response({}, service.ignoreProfile ? "t3_uniform" : profile, members));
    return new Response("?", { status: 404 });
  };
  vi.stubGlobal("fetch", g.fetch);
});

const call = (method: string, path: string, body?: unknown, token = "admin-token", e = env()) =>
  worker.fetch(new Request(`https://api.example${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Origin: "http://localhost:5174", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  }), e);

const custom = {
  id: "bi-ede-v2-retrained", name: "BI-EDE v2 (retrained)", version: "2.0.0", members: ["convnext_tiny", "efficientnet_b0"],
  fusionMethod: "uniform_soft_voting", profile: null, regime: "T3", seed: 7, inputSize: 384,
  endpoint: { mode: "custom", url: "https://new-space.hf.space", token: "new-token" },
  evaluation: [{ label: "Internal test", cohort: "443 images", accuracy: 91.2, macroF1: 90.1, auc: 98.7, note: "" }]
};

describe("admin access", () => {
  it("needs a signed-in administrator", async () => {
    expect((await call("GET", "/api/admin/models", undefined, "bad")).status).toBe(401);
    expect((await call("GET", "/api/admin/models", undefined, "good-token")).status).toBe(403);
    expect((await call("GET", "/api/admin/models")).status).toBe(200);
  });
  it("allows PATCH in CORS preflight", async () => {
    const res = await worker.fetch(new Request("https://api.example/api/admin/models/x", { method: "OPTIONS", headers: { Origin: "http://localhost:5174" } }), env());
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5174");
  });
});

describe("thesis presets", () => {
  it("installs the three T3 models and activates the primary one", async () => {
    const res = await call("POST", "/api/admin/models/presets");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.added).toEqual(["bi-ede-t3-uniform", "bi-ede-t3-weighted", "bi-ede-t3-convnext"]);
    expect(body.activeModelId).toBe("bi-ede-t3-uniform");
    expect(g.get("settings", "inference")!.activeModelId).toBe("bi-ede-t3-uniform");
    expect(g.get("models", "bi-ede-t3-uniform")!.status).toBe("active");
    expect(g.get("models", "bi-ede-t3-convnext")!.evaluation).toEqual([expect.objectContaining({ accuracy: 75.68, macroF1: 74.95, auc: 96.56 })]);
    // Idempotent.
    expect((await (await call("POST", "/api/admin/models/presets")).json() as any).added).toEqual([]);
  });

  it("matches the verified thesis numbers", () => {
    const byId = Object.fromEntries(THESIS_PRESETS.map(p => [p.id, p.evaluation![0]]));
    expect(byId["bi-ede-t3-uniform"]).toMatchObject({ accuracy: 51.02, macroF1: 45.46, auc: 92.85 });
    expect(byId["bi-ede-t3-weighted"]).toMatchObject({ accuracy: 64.05, macroF1: 61.8, auc: 95.35 });
  });

  it("makes the app use the active model right away", async () => {
    await call("POST", "/api/admin/models/presets");
    const card = await (await worker.fetch(new Request("https://api.example/api/model"), env())).json() as any;
    expect(card).toMatchObject({ configured: true, reachable: true, source: "registry" });
    expect(card.active.id).toBe("bi-ede-t3-uniform");
    expect(card.active.updatedBy).toBeUndefined();
    expect(card.info.profile).toBe("t3_uniform");
    expect(JSON.stringify(card)).not.toContain("infer-secret");
    const list = await (await worker.fetch(new Request("https://api.example/api/models"), env())).json() as any;
    expect(list.activeModelId).toBe("bi-ede-t3-uniform");
    expect(list.models).toHaveLength(3);
  });
});

describe("create / update", () => {
  it("creates a custom-endpoint model, stores secrets separately and never returns the token", async () => {
    const res = await call("POST", "/api/admin/models", custom);
    expect(res.status).toBe(200);
    const { model } = await res.json() as any;
    expect(model).toMatchObject({ id: "bi-ede-v2-retrained", status: "standby", architecture: "ensemble", classOrder: ["healthy", "fungal", "mosaic_virus"] });
    expect(model.endpoint).toEqual({ mode: "custom", url: "https://new-space.hf.space/predict", hasToken: true, hasHfToken: false });
    expect(JSON.stringify(model)).not.toContain("new-token");
    expect(g.get("modelSecrets", "bi-ede-v2-retrained")).toMatchObject({ predictUrl: "https://new-space.hf.space/predict", token: "new-token" });
    expect(g.get("models", "bi-ede-v2-retrained")!.token).toBeUndefined();
    expect((await call("POST", "/api/admin/models", custom)).status).toBe(409);
  });

  it.each([
    [{ ...custom, id: "Bad Id" }, "id"],
    [{ ...custom, members: [] }, "members"],
    [{ ...custom, endpoint: { mode: "custom", url: "http://evil.example/predict" } }, "https://"],
    [{ ...custom, classOrder: ["healthy", "fungal", "mosaic_virus", "white_mold"] }, "classOrder"],
    [{ ...custom, evaluation: [{ label: "x", accuracy: 120 }] }, "percentage"],
    [{ ...custom, members: ["convnext_tiny"], fusionMethod: "uniform_soft_voting" }, "single_model"]
  ])("validates input %#", async (body, message) => {
    const res = await call("POST", "/api/admin/models", body);
    expect(res.status).toBe(400);
    expect((await res.json() as any).message).toContain(message);
  });

  it("allows http://localhost only in development", async () => {
    const local = { ...custom, endpoint: { mode: "custom", url: "http://127.0.0.1:7860/predict" } };
    expect((await call("POST", "/api/admin/models", local)).status).toBe(400);
    expect((await call("POST", "/api/admin/models", local, "admin-token", env({ ENVIRONMENT: "development" }))).status).toBe(200);
  });

  it("updates fields, keeps the token unless replaced, and records events", async () => {
    await call("POST", "/api/admin/models", custom);
    const res = await call("PATCH", "/api/admin/models/bi-ede-v2-retrained", { version: "2.0.1", endpoint: { mode: "custom", url: "https://new-space.hf.space/predict" } });
    expect(res.status).toBe(200);
    expect(g.get("models", "bi-ede-v2-retrained")!.version).toBe("2.0.1");
    expect(g.get("modelSecrets", "bi-ede-v2-retrained")!.token).toBe("new-token");
    await call("PATCH", "/api/admin/models/bi-ede-v2-retrained", { endpoint: { mode: "default" } });
    expect(g.get("modelSecrets", "bi-ede-v2-retrained")).toBeNull();
    const list = await (await call("GET", "/api/admin/models")).json() as any;
    expect(list.events.map((e: any) => e.action)).toEqual(["updated", "updated", "created"]);
    expect(list.events[0].by).toBe("admin@example.com");
    expect(list.defaultEndpoint).toMatchObject({ configured: true, url: "https://user-bi-ede.hf.space", hasToken: true });
  });

  it("returns 404 for unknown models", async () => {
    expect((await call("PATCH", "/api/admin/models/nope-model", { version: "1" })).status).toBe(404);
  });
});

describe("test / activate / retire / delete", () => {
  beforeEach(async () => { await call("POST", "/api/admin/models/presets"); });

  it("tests a model end to end", async () => {
    const { report } = await (await call("POST", "/api/admin/models/bi-ede-t3-convnext/test")).json() as any;
    expect(report.ok).toBe(true);
    expect(report.checks.map((c: any) => c.id)).toEqual(["health", "model_info", "class_order", "profile", "members", "not_dummy", "predict"]);
    const predictCall = g.calls.filter(c => c.url.endsWith("/predict")).pop()!;
    expect(JSON.parse(String(predictCall.init!.body))).toMatchObject({ mimeType: "image/png", profile: "t3_convnext" });
  });

  it("activates after a passing test and moves the old model to standby", async () => {
    const res = await call("POST", "/api/admin/models/bi-ede-t3-convnext/activate");
    const body = await res.json() as any;
    expect(body).toMatchObject({ activated: true, previousModelId: "bi-ede-t3-uniform" });
    expect(g.get("settings", "inference")!.activeModelId).toBe("bi-ede-t3-convnext");
    expect(g.get("models", "bi-ede-t3-convnext")!.status).toBe("active");
    expect(g.get("models", "bi-ede-t3-uniform")!.status).toBe("standby");
    const health = await (await worker.fetch(new Request("https://api.example/api/health"), env())).json() as any;
    expect(health.activeModelId).toBe("bi-ede-t3-convnext");
  });

  it("does not activate when the test fails, unless forced", async () => {
    service.up = false;
    const blocked = await (await call("POST", "/api/admin/models/bi-ede-t3-weighted/activate")).json() as any;
    expect(blocked).toMatchObject({ activated: false, code: "MODEL_TEST_FAILED" });
    expect(g.get("settings", "inference")!.activeModelId).toBe("bi-ede-t3-uniform");
    const forced = await (await call("POST", "/api/admin/models/bi-ede-t3-weighted/activate", { force: true })).json() as any;
    expect(forced.activated).toBe(true);
    const events = (await (await call("GET", "/api/admin/models")).json() as any).events;
    expect(events[0].detail).toContain("forced");
  });

  it("does not silently activate a dummy bundle", async () => {
    service.dummy = true;
    const res = await (await call("POST", "/api/admin/models/bi-ede-t3-weighted/activate")).json() as any;
    expect(res).toMatchObject({ activated: false, code: "MODEL_IS_DUMMY" });
  });

  it("catches a service that ignores profiles", async () => {
    service.ignoreProfile = true;
    const { report } = await (await call("POST", "/api/admin/models/bi-ede-t3-convnext/test")).json() as any;
    expect(report.ok).toBe(false);
    expect(report.checks.find((c: any) => c.id === "predict").detail).toContain("profile");
  });

  it("protects the active model and deletes only retired ones", async () => {
    expect((await call("PATCH", "/api/admin/models/bi-ede-t3-uniform", { status: "retired" })).status).toBe(409);
    expect((await call("DELETE", "/api/admin/models/bi-ede-t3-weighted")).status).toBe(409);
    expect((await call("PATCH", "/api/admin/models/bi-ede-t3-weighted", { status: "retired" })).status).toBe(200);
    expect((await call("POST", "/api/admin/models/bi-ede-t3-weighted/activate")).status).toBe(409);
    const publicList = await (await worker.fetch(new Request("https://api.example/api/models"), env())).json() as any;
    expect(publicList.models.map((m: any) => m.id)).not.toContain("bi-ede-t3-weighted");
    expect((await call("DELETE", "/api/admin/models/bi-ede-t3-weighted")).status).toBe(200);
    expect(g.get("models", "bi-ede-t3-weighted")).toBeNull();
  });

  it("explains a missing endpoint instead of failing silently", async () => {
    const { report } = await (await call("POST", "/api/admin/models/bi-ede-t3-uniform/test", undefined, "admin-token", env({ AI_INFERENCE_URL: undefined }))).json() as any;
    expect(report.ok).toBe(false);
    expect(report.checks[0].detail).toContain("AI_INFERENCE_URL");
  });
});
