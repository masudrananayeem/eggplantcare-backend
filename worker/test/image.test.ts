import { describe, expect, it } from "vitest";
import { bytesToBase64, hasExpectedSignature, isOwnedLeafImagePath, sha256Hex } from "../src/image";
import { FsInt, toFirestoreFields } from "../src/google";

describe("image helpers", () => {
  it("checks signatures", () => {
    expect(hasExpectedSignature(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg")).toBe(true);
    expect(hasExpectedSignature(new Uint8Array([0x89, 0x50]), "image/png")).toBe(false);
    expect(hasExpectedSignature(new Uint8Array([0xff, 0xd8, 0xff]), "image/png")).toBe(false);
  });
  it("base64-encodes large buffers", () => {
    const bytes = new Uint8Array(200_000).map((_, i) => i % 256);
    expect(Buffer.from(bytesToBase64(bytes), "base64").equals(Buffer.from(bytes))).toBe(true);
  });
  it("hashes like sha256sum", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("only accepts the caller's leaf-images path", () => {
    expect(isOwnedLeafImagePath("leaf-images/u1/abc-leaf.jpg", "u1")).toBe(true);
    expect(isOwnedLeafImagePath("leaf-images/u2/abc-leaf.jpg", "u1")).toBe(false);
    expect(isOwnedLeafImagePath("leaf-images/u1/../u2/x.jpg", "u1")).toBe(false);
    expect(isOwnedLeafImagePath("leaf-images/u1/..", "u1")).toBe(false);
    expect(isOwnedLeafImagePath("profile-images/u1/avatar", "u1")).toBe(false);
  });
});

describe("Firestore encoding", () => {
  it("encodes nested values with explicit integers", () => {
    expect(toFirestoreFields({ a: 1, b: new FsInt(5), c: [true], d: { e: "x" }, f: null, g: undefined })).toEqual({
      a: { doubleValue: 1 },
      b: { integerValue: "5" },
      c: { arrayValue: { values: [{ booleanValue: true }] } },
      d: { mapValue: { fields: { e: { stringValue: "x" } } } },
      f: { nullValue: null }
    });
  });
});
