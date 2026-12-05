/**
 * In-memory stand-ins for Google OAuth, Cloud Storage and the Firestore REST API,
 * plus a programmable inference service. Enough of each API for the Worker's calls.
 */
import { fromFirestoreFields, toFirestoreFields } from "../src/google";

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
type Fields = Record<string, any>;
export type Call = { url: string; init?: RequestInit };

export class FakeGoogle {
  docs = new Map<string, Fields>();
  calls: Call[] = [];
  firestoreDown = false;
  storage = new Map<string, { bytes: Uint8Array; contentType: string; generation: string }>();
  /** Firebase Auth users (Identity Toolkit admin API); authDenied = service account lacks the IAM role. */
  authUsers = new Map<string, { localId: string; email: string; displayName?: string; customAttributes?: string; disabled?: boolean; validSince?: string; createdAt?: string; lastLoginAt?: string }>();
  authDenied = false;
  inference: (url: string, init: RequestInit | undefined, body: any) => Response | Promise<Response> = () => new Response("no inference", { status: 500 });

  put(collection: string, id: string, data: Record<string, unknown>) { this.docs.set(`${collection}/${id}`, toFirestoreFields(data)); }
  get(collection: string, id: string) { const f = this.docs.get(`${collection}/${id}`); return f ? fromFirestoreFields(f) : null; }
  list(collection: string) {
    return [...this.docs.entries()].filter(([k]) => k.startsWith(`${collection}/`) && k.split("/").length === 2)
      .map(([k, f]) => ({ id: k.split("/")[1], data: fromFirestoreFields(f) }));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    this.calls.push({ url, init });
    const method = (init?.method || "GET").toUpperCase();
    if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "gtoken", expires_in: 3600 });
    if (url.startsWith("https://storage.googleapis.com/storage/v1/b/")) {
      const m = url.match(/\/o\/([^?]+)/)!;
      const obj = this.storage.get(decodeURIComponent(m[1]));
      if (!obj) return new Response("{}", { status: 404 });
      if (url.includes("alt=media")) return new Response(obj.bytes);
      return Response.json({ size: String(obj.bytes.length), contentType: obj.contentType, generation: obj.generation });
    }
    if (url.startsWith("https://identitytoolkit.googleapis.com/v1/projects/")) return this.identity(url, method, init);
    const fs = url.match(/^https:\/\/firestore\.googleapis\.com\/v1\/projects\/[^/]+\/databases\/\(default\)\/documents(.*)$/);
    if (fs) {
      if (this.firestoreDown) return new Response("down", { status: 503 });
      return this.firestore(fs[1], method, init);
    }
    let body: any = undefined;
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = undefined; }
    return this.inference(url, init, body);
  };

  private firestore(rest: string, method: string, init?: RequestInit): Response {
    const [pathPart, query = ""] = rest.split("?");
    const params = new URLSearchParams(query);
    if (pathPart === ":commit" && method === "POST") return this.commit(JSON.parse(String(init!.body)));
    if (pathPart === ":runQuery" && method === "POST") {
      const q = JSON.parse(String(init!.body)).structuredQuery;
      const col = q.from[0].collectionId;
      let rows = this.list(col).filter(r => matches(r.data, q.where));
      const order = q.orderBy?.[0];
      if (order && order.field.fieldPath !== "at") {
        const dir = order.direction === "DESCENDING" ? -1 : 1;
        rows = rows.sort((a, b) => dir * (Number(pick(a.data, order.field.fieldPath)) - Number(pick(b.data, order.field.fieldPath))));
      } else {
        rows = rows.sort((a, b) => String(b.data.at).localeCompare(String(a.data.at)) || b.id.localeCompare(a.id));
      }
      rows = rows.slice(0, q.limit || 100);
      return Response.json(rows.map(r => ({ document: { name: `x/${col}/${r.id}`, fields: toFirestoreFields(r.data) } })));
    }
    const parts = pathPart.replace(/^\//, "").split("/").map(decodeURIComponent);
    if (parts.length === 1 && method === "GET") {
      return Response.json({ documents: this.list(parts[0]).map(r => ({ name: `x/${parts[0]}/${r.id}`, fields: this.docs.get(`${parts[0]}/${r.id}`) })) });
    }
    if (parts.length === 1 && method === "POST") {
      const id = params.get("documentId")!;
      const key = `${parts[0]}/${id}`;
      if (this.docs.has(key)) return new Response("{}", { status: 409 });
      this.docs.set(key, JSON.parse(String(init!.body)).fields);
      return Response.json({ name: key });
    }
    const key = `${parts[0]}/${parts[1]}`;
    if (method === "GET") return this.docs.has(key) ? Response.json({ name: key, fields: this.docs.get(key) }) : new Response("{}", { status: 404 });
    if (method === "DELETE") {
      if (!this.docs.has(key) && params.get("currentDocument.exists") === "true") return new Response("{}", { status: 404 });
      this.docs.delete(key);
      return Response.json({});
    }
    return new Response("unsupported", { status: 500 });
  }

  private identity(url: string, method: string, init?: RequestInit): Response {
    if (this.authDenied) return new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED" } }), { status: 403 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("accounts:batchGet") && method === "GET") return Response.json({ users: [...this.authUsers.values()] });
    if (url.endsWith("accounts:lookup") && method === "POST") {
      const users = [...this.authUsers.values()].filter(u => (body.email || []).includes(u.email) || (body.localId || []).includes(u.localId));
      return Response.json(users.length ? { users } : {});
    }
    if (url.endsWith("accounts:update") && method === "POST") {
      const u = this.authUsers.get(body.localId);
      if (!u) return new Response(JSON.stringify({ error: { message: "USER_NOT_FOUND" } }), { status: 400 });
      if (body.customAttributes !== undefined) u.customAttributes = body.customAttributes;
      if (body.validSince !== undefined) u.validSince = body.validSince;
      return Response.json({ localId: u.localId });
    }
    return new Response("unsupported", { status: 500 });
  }

  private commit(body: { writes: any[] }): Response {
    const keyOf = (name: string) => name.split("/documents/")[1];
    for (const w of body.writes) {
      const key = keyOf(w.update?.name || w.delete);
      const exists = w.currentDocument?.exists;
      if (exists === false && this.docs.has(key)) return new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS", message: "Document already exists" } }), { status: 409 });
      if (exists === true && !this.docs.has(key)) return new Response(JSON.stringify({ error: { status: "NOT_FOUND", message: "No document to update" } }), { status: 404 });
    }
    for (const w of body.writes) {
      if (w.delete) { this.docs.delete(keyOf(w.delete)); continue; }
      const key = keyOf(w.update.name);
      if (w.updateMask) {
        const current = { ...(this.docs.get(key) || {}) };
        for (const f of w.updateMask.fieldPaths) {
          if (f in w.update.fields) current[f] = w.update.fields[f]; else delete current[f];
        }
        this.docs.set(key, current);
      } else this.docs.set(key, w.update.fields);
    }
    return Response.json({ writeResults: [] });
  }
}

function pick(data: Record<string, any>, path: string): any {
  return path.split(".").reduce((v, k) => (v && typeof v === "object" ? v[k] : undefined), data as any);
}

function value(v: any): any {
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("stringValue" in v) return v.stringValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(value);
  return null;
}

/** Enough of Firestore's structured-query filters for the Worker: EQUAL, >=, IN (single or AND). */
function matches(data: Record<string, any>, where: any): boolean {
  if (!where) return true;
  if (where.compositeFilter) return where.compositeFilter.filters.every((f: any) => matches(data, f));
  const f = where.fieldFilter;
  const actual = pick(data, f.field.fieldPath);
  const expected = value(f.value);
  if (f.op === "EQUAL") return actual === expected;
  if (f.op === "GREATER_THAN_OR_EQUAL") return typeof actual === "number" && actual >= expected;
  if (f.op === "IN") return expected.includes(actual);
  throw new Error(`fake runQuery: unsupported op ${f.op}`);
}

export async function makePrivateKeyPem() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]
  );
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\\n${der.toString("base64").match(/.{1,64}/g)!.join("\\n")}\\n-----END PRIVATE KEY-----\\n`;
}

/** A valid contract-v2 response; `profile` adds the v2 service profile fields. */
export function v2Response(over: Record<string, unknown> = {}, profile?: string, members = ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]) {
  return {
    contractVersion: "bi-ede-inference/2",
    classOrder: ["healthy", "fungal", "mosaic_virus"],
    probabilities: [0.15, 0.25, 0.6],
    members: members.map((name, i) => ({ name, probabilities: i === 0 ? [0.1, 0.2, 0.7] : [0.2, 0.3, 0.5] })),
    fusion: { method: members.length === 1 ? "single_model" : "uniform_soft_voting", ...(profile ? { profile } : {}) },
    model: { bundleId: "test-bundle", seed: 42, inputSize: 384, dummy: false, ...(profile ? { profile } : {}) },
    timingMs: 12,
    ...over
  };
}

export function modelInfo(profile = "t3_uniform", members = ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"], dummy = false) {
  return {
    bundleId: "biede-T3-best_challenge-seed42", dummy, profile, defaultProfile: "t3_uniform",
    profiles: [{ id: "t3_uniform", members: ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"] }, { id: "t3_weighted" }, { id: "t3_convnext", members: ["convnext_tiny"] }],
    classOrder: ["healthy", "fungal", "mosaic_virus"], regime: "T3", checkpointPolicy: "best_challenge", seed: 42,
    preprocessing: { inputSize: 384, resizeMode: "letterbox", padRGB: [255, 255, 255] },
    fusion: { method: members.length === 1 ? "single_model" : "uniform_soft_voting" },
    members: members.map(name => ({ name, sha256: "a".repeat(64) })),
    manifestSha256: "b".repeat(64)
  };
}
