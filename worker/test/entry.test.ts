import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

describe("Worker entry module", () => {
  it("exports only the fetch handler and functions (workerd rejects other named exports)", () => {
    for (const [name, value] of Object.entries(entry)) {
      if (name === "default") expect(typeof (value as { fetch?: unknown }).fetch).toBe("function");
      else expect(typeof value, name).toBe("function");
    }
  });
});
