/** v9.3 additions: Admins tab API, user feedback on scans, admin insights (scans per day + feedback). */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeGoogle, makePrivateKeyPem } from "./fakeGoogle";
import { FsInt } from "../src/google";

vi.mock("jose", async importOriginal => {
  const actual = await importOriginal<typeof import("jose")>();
  return {
    ...actual,
    createRemoteJWKSet: () => (() => undefined),
    jwtVerify: async (token: string) => {
      if (token === "good-token") return { payload: { sub: "user-1", email: "grower@example.com" } };
      if (token === "other-token") return { payload: { sub: "user-2", email: "other@example.com" } };
      if (token === "admin-token") return { payload: { sub: "admin-1", admin: true, email: "admin@example.com" } };
      throw new Error("bad token");
    }
  };
});

const worker = (await import("../src/index")).default;
let pem = "";
let g: FakeGoogle;
beforeAll(async () => { pem = await makePrivateKeyPem(); });

const env = () => ({
  FIREBASE_PROJECT_ID: "demo-project",
  FIREBASE_CLIENT_EMAIL: "worker@demo-project.iam.gserviceaccount.com",
  FIREBASE_PRIVATE_KEY: pem,
  AI_INFERENCE_URL: "https://infer.example/predict",
  CLASS_ORDER: "healthy,fungal,mosaic_virus"
});

beforeEach(() => {
  g = new FakeGoogle();
  vi.stubGlobal("fetch", g.fetch);
  g.authUsers.set("admin-1", { localId: "admin-1", email: "admin@example.com", customAttributes: JSON.stringify({ admin: true }), lastLoginAt: "1764900000000" });
  g.authUsers.set("user-1", { localId: "user-1", email: "grower@example.com", customAttributes: JSON.stringify({ team: "field" }) });
  g.authUsers.set("user-2", { localId: "user-2", email: "other@example.com" });
});

const call = (method: string, path: string, body?: unknown, token = "admin-token") =>
  worker.fetch(new Request(`https://api.example${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  }), env() as never);

const claims = (uid: string) => JSON.parse(g.authUsers.get(uid)?.customAttributes || "{}");

describe("Admins tab API", () => {
  it("is for administrators only", async () => {
    expect((await call("GET", "/api/admin/admins", undefined, "bad")).status).toBe(401);
    expect((await call("GET", "/api/admin/admins", undefined, "good-token")).status).toBe(403);
    expect((await call("POST", "/api/admin/admins", { email: "x@y.com" }, "good-token")).status).toBe(403);
  });

  it("lists only accounts with the admin claim", async () => {
    const res = await call("GET", "/api/admin/admins");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.me).toBe("admin-1");
    expect(body.admins.map((a: any) => a.email)).toEqual(["admin@example.com"]);
    expect(body.admins[0].lastSignInAt).toMatch(/^2025-/);
  });

  it("grants admin by email, keeps other claims and records an event", async () => {
    const res = await call("POST", "/api/admin/admins", { email: "  Grower@Example.com " });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).alreadyAdmin).toBe(false);
    expect(claims("user-1")).toEqual({ team: "field", admin: true });
    const events = g.list("adminEvents");
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ action: "admin.grant", targetEmail: "grower@example.com", by: "admin@example.com" });
    const list = await (await call("GET", "/api/admin/admins")).json() as any;
    expect(list.admins).toHaveLength(2);
    expect(list.events[0].action).toBe("admin.grant");
    expect(((await (await call("POST", "/api/admin/admins", { email: "grower@example.com" })).json()) as any).alreadyAdmin).toBe(true);
  });

  it("explains unknown emails, bad input and a missing IAM role", async () => {
    const unknown = await call("POST", "/api/admin/admins", { email: "nobody@example.com" });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as any).code).toBe("USER_NOT_FOUND");
    expect((await call("POST", "/api/admin/admins", { email: "not-an-email" })).status).toBe(400);
    g.authDenied = true;
    const denied = await call("GET", "/api/admin/admins");
    expect(denied.status).toBe(403);
    const body = await denied.json() as any;
    expect(body.code).toBe("AUTH_ADMIN_PERMISSION");
    expect(body.message).toContain("Firebase Authentication Admin");
    expect(body.details).toEqual({
      serviceAccount: "worker@demo-project.iam.gserviceaccount.com",
      projectId: "demo-project",
      role: "Firebase Authentication Admin",
      iamUrl: "https://console.cloud.google.com/iam-admin/iam?project=demo-project"
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
  });

  it("reports its release on / and /api/health", async () => {
    const root = await (await call("GET", "/")).json() as any;
    expect(root.release).toBe("9.4.0");
    const health = await (await call("GET", "/api/health")).json() as any;
    expect(health.release).toBe("9.4.0");
  });

  it("removes admin, ends that account's sessions, and protects self and the last admin", async () => {
    g.authUsers.set("user-1", { localId: "user-1", email: "grower@example.com", customAttributes: JSON.stringify({ admin: true, team: "field" }) });
    expect(((await (await call("DELETE", "/api/admin/admins/admin-1")).json()) as any).code).toBe("CANNOT_REMOVE_SELF");
    expect((await call("DELETE", "/api/admin/admins/user-2")).status).toBe(404);
    const res = await call("DELETE", "/api/admin/admins/user-1");
    expect(res.status).toBe(200);
    expect(claims("user-1")).toEqual({ team: "field" });
    expect(g.authUsers.get("user-1")?.validSince).toMatch(/^\d+$/);
    expect(g.list("adminEvents")[0].data.action).toBe("admin.revoke");
    // Only one admin left (and the caller is not even listed as one) → refuse.
    g.authUsers.set("admin-1", { localId: "admin-1", email: "admin@example.com" });
    g.authUsers.set("user-2", { localId: "user-2", email: "other@example.com", customAttributes: JSON.stringify({ admin: true }) });
    const last = await call("DELETE", "/api/admin/admins/user-2");
    expect(last.status).toBe(409);
    expect(((await last.json()) as any).code).toBe("LAST_ADMIN");
  });
});

describe("feedback on a scan", () => {
  beforeEach(() => {
    g.put("scans", "scan1", { userId: "user-1", classId: "fungal", confidence: 0.8, createdAt: "2026-12-05T10:00:00.000Z", createdAtMs: new FsInt(Date.parse("2026-12-05T10:00:00.000Z")) });
  });

  it("only the owner can leave feedback", async () => {
    expect((await call("POST", "/api/scans/scan1/feedback", { verdict: "correct" }, "bad")).status).toBe(401);
    expect((await call("POST", "/api/scans/scan1/feedback", { verdict: "correct" }, "other-token")).status).toBe(404);
    expect((await call("POST", "/api/scans/missing/feedback", { verdict: "correct" }, "good-token")).status).toBe(404);
  });

  it("validates the answer", async () => {
    for (const body of [{}, { verdict: "maybe" }, { verdict: "wrong", actualClass: "spider_mite" }]) {
      expect((await call("POST", "/api/scans/scan1/feedback", body, "good-token")).status).toBe(400);
    }
    const same = await call("POST", "/api/scans/scan1/feedback", { verdict: "wrong", actualClass: "fungal" }, "good-token");
    expect(((await same.json()) as any).message).toContain("Correct");
  });

  it("stores only the feedback field and can be changed", async () => {
    const ok = await call("POST", "/api/scans/scan1/feedback", { verdict: "correct", actualClass: "healthy", note: "looks right" }, "good-token");
    expect(ok.status).toBe(200);
    let doc = g.get("scans", "scan1") as any;
    expect(doc.feedback).toMatchObject({ verdict: "correct", actualClass: null, note: "looks right" });
    expect(doc.confidence).toBe(0.8);
    expect(doc.classId).toBe("fungal");
    const note = "x\u0007y\n" + "z".repeat(400);
    await call("POST", "/api/scans/scan1/feedback", { verdict: "wrong", actualClass: "mosaic_virus", note }, "good-token");
    doc = g.get("scans", "scan1") as any;
    expect(doc.feedback.verdict).toBe("wrong");
    expect(doc.feedback.actualClass).toBe("mosaic_virus");
    expect(doc.feedback.note.startsWith("xy\nz")).toBe(true);
    expect(doc.feedback.note.length).toBe(300);
  });
});

describe("admin insights", () => {
  it("counts scans per local day and summarises feedback", async () => {
    const at = (iso: string) => new FsInt(Date.parse(iso));
    // Dhaka is UTC+6 → getTimezoneOffset() = -360. 2026-12-05T20:00Z is already 6 Dec in Dhaka.
    g.put("scans", "a", { userId: "u", classId: "healthy", createdAtMs: at("2026-12-05T20:00:00Z"), feedback: { verdict: "correct", actualClass: null, note: "", at: "x" } });
    g.put("scans", "b", { userId: "u", classId: "fungal", createdAtMs: at("2026-12-05T10:00:00Z"), feedback: { verdict: "wrong", actualClass: "healthy", note: "", at: "x" } });
    g.put("scans", "c", { userId: "u", classId: "fungal", createdAtMs: at("2026-12-05T09:00:00Z") });
    g.put("scans", "d", { userId: "u", classId: "legacy_class", createdAtMs: at("2026-12-04T09:00:00Z") });
    g.put("scans", "old", { userId: "u", classId: "healthy", createdAtMs: at("2026-10-01T09:00:00Z"), feedback: { verdict: "wrong", actualClass: "unsure", note: "", at: "x" } });
    expect((await call("GET", "/api/admin/insights", undefined, "good-token")).status).toBe(403);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T03:00:00Z")); // 09:00 on 6 Dec in Dhaka
    try {
      const res = await call("GET", "/api/admin/insights?days=7&tzOffset=-360");
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.days).toHaveLength(7);
      expect(body.days[6].date).toBe("2026-12-06");
      expect(body.days[0].date).toBe("2026-11-30");
      const day = (d: string) => body.days.find((x: any) => x.date === d);
      expect(day("2026-12-06")).toMatchObject({ total: 1, byClass: { healthy: 1 } });
      expect(day("2026-12-05")).toMatchObject({ total: 2, byClass: { fungal: 2 } });
      expect(day("2026-12-04").byClass.other).toBe(1);
      expect(body.rangeTotal).toBe(4);
      expect(body.feedback).toMatchObject({ correct: 1, wrong: 2, total: 3 });
      expect(body.feedback.byPredicted.fungal).toEqual({ correct: 0, wrong: 1 });
      expect(body.feedback.reportedActual).toMatchObject({ healthy: 1, unsure: 1 });
    } finally { vi.useRealTimers(); }
  });
});
