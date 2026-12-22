import { describe, expect, it } from "vitest";

import { parseOnlyChainIds, requireShadowMode } from "../../../src/utils/runtimeEnv.js";

describe("runtime env", () => {
  it("parses ONLY_CHAIN_IDS and defaults to all when unset/blank", () => {
    expect(parseOnlyChainIds(undefined)).toBeUndefined();
    expect(parseOnlyChainIds("")).toBeUndefined();
    expect(parseOnlyChainIds("  ")).toBeUndefined();
    expect(parseOnlyChainIds("999")).toEqual([999]);
    expect(parseOnlyChainIds("1, 999, 8453,999")).toEqual([1, 999, 8453]);
  });

  it("rejects invalid ONLY_CHAIN_IDS entries", () => {
    expect(() => parseOnlyChainIds("999,abc")).toThrow(/ONLY_CHAIN_IDS/);
    expect(() => parseOnlyChainIds("0")).toThrow(/ONLY_CHAIN_IDS/);
    expect(() => parseOnlyChainIds("-1")).toThrow(/ONLY_CHAIN_IDS/);
  });

  it("requires explicit SHADOW_MODE=1", () => {
    expect(requireShadowMode("1")).toBe(true);
    expect(() => requireShadowMode(undefined)).toThrow(/SHADOW_MODE/);
    expect(() => requireShadowMode("0")).toThrow(/SHADOW_MODE/);
    expect(() => requireShadowMode("true")).toThrow(/SHADOW_MODE/);
  });
});
