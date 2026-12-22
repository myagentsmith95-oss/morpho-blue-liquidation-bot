export function parseOnlyChainIds(raw: string | undefined): number[] | undefined {
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  const chainIds: number[] = [];
  for (const part of trimmed.split(",")) {
    const value = part.trim();
    if (!/^[0-9]+$/.test(value)) {
      throw new Error(`Invalid ONLY_CHAIN_IDS entry: "${part}"`);
    }

    const chainId = Number(value);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
      throw new Error(`Invalid ONLY_CHAIN_IDS chain ID: "${part}"`);
    }

    if (!chainIds.includes(chainId)) chainIds.push(chainId);
  }

  return chainIds.length > 0 ? chainIds : undefined;
}

export function requireShadowMode(raw: string | undefined): true {
  if (raw !== "1") {
    throw new Error("SHADOW_MODE=1 is required. Refusing to start without explicit shadow mode.");
  }
  return true;
}
