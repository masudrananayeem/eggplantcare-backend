import { describe, expect, it } from "vitest";
import { normalizeInference, parseClassOrder, CONTRACT_V2 } from "../src/contract";
import { ApiError } from "../src/errors";

const order = parseClassOrder(undefined);
const v2 = (over: Record<string, unknown> = {}) => ({
  contractVersion: CONTRACT_V2,
  classOrder: ["healthy", "fungal", "mosaic_virus"],
  probabilities: [0.1, 0.7, 0.2],
  members: [
    { name: "mobilenet_v3_small", probabilities: [0.2, 0.6, 0.2] },
    { name: "efficientnet_b0", probabilities: [0.05, 0.8, 0.15] },
    { name: "convnext_tiny", probabilities: [0.05, 0.7, 0.25] }
  ],
  fusion: { method: "uniform_soft_voting" },
  model: { bundleId: "biede-T3-seed42", regime: "T3", checkpointPolicy: "best_challenge", seed: 42, inputSize: 224, dummy: false },
  timingMs: 81.6,
  ...over
});

describe("class order", () => {
  it("defaults to the protocol order", () => expect(order).toEqual(["healthy", "fungal", "mosaic_virus"]));
  it("rejects duplicates", () => expect(() => parseClassOrder("a,a")).toThrow());
});

describe("contract v2", () => {
  it("normalizes a valid ensemble response", () => {
    const r = normalizeInference(v2(), order);
    expect(r.classId).toBe("fungal");
    expect(r.disease).toBe("Fungal leaf disease");
    expect(r.confidence).toBeCloseTo(0.7);
    expect(r.probabilities).toEqual({ healthy: 0.1, fungal: 0.7, mosaic_virus: 0.2 });
    expect(r.topPredictions.map(p => p.classId)).toEqual(["fungal", "mosaic_virus", "healthy"]);
    expect(r.members).toHaveLength(3);
    expect(r.model?.seed).toBe(42);
    expect(r.inferenceMs).toBe(82);
  });
  it("breaks ties by canonical order (like argmax)", () => {
    const r = normalizeInference(v2({ probabilities: [0.4, 0.4, 0.2], members: [] }), order);
    expect(r.classId).toBe("healthy");
  });
  it("rejects a different class order", () => {
    expect(() => normalizeInference(v2({ classOrder: ["fungal", "healthy", "mosaic_virus"] }), order)).toThrow(ApiError);
  });
  it("rejects probabilities that do not sum to 1", () => {
    expect(() => normalizeInference(v2({ probabilities: [0.5, 0.5, 0.5] }), order)).toThrow(/sum to 1/);
  });
  it("rejects NaN / out of range member probabilities", () => {
    expect(() => normalizeInference(v2({ members: [{ name: "x", probabilities: [1.2, -0.2, 0] }] }), order)).toThrow(ApiError);
  });
  it("rejects a four-class (e.g. White Mold) output", () => {
    expect(() => normalizeInference(v2({ classOrder: ["healthy", "fungal", "mosaic_virus", "white_mold"], probabilities: [0.25, 0.25, 0.25, 0.25] }), order)).toThrow(ApiError);
  });
});

describe("legacy v1", () => {
  it("accepts canonical class IDs", () => {
    const r = normalizeInference({ classId: "mosaic_virus", disease: "anything", confidence: 0.9 }, order);
    expect(r.disease).toBe("Mosaic Virus");
    expect(r.contractVersion).toBe("legacy/1");
  });
  it("rejects classes outside the study (e.g. early blight)", () => {
    expect(() => normalizeInference({ classId: "early_blight", disease: "Early blight", confidence: 0.94 }, order)).toThrow(/unknown class/);
  });
});

describe("cross-service fixture", () => {
  it("accepts the response actually produced by /inference-service", async () => {
    const { readFileSync } = await import("node:fs");
    const fixture = JSON.parse(readFileSync(new URL("../../contract-fixtures/predict_v2_example.json", import.meta.url), "utf8"));
    const r = normalizeInference(fixture, order);
    expect(r.contractVersion).toBe(CONTRACT_V2);
    expect(r.members.map(m => m.name)).toEqual(["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]);
    expect(r.model?.dummy).toBe(true);
    expect(r.model?.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
