import type { DataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import type { LiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import type { AccrualPosition } from "@morpho-org/blue-sdk";
import { parseEther, type Address } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  simulateCalls: vi.fn(),
  getGasPrice: vi.fn(),
  writeContract: vi.fn(),
  readContract: vi.fn(),
}));

vi.mock("viem/actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/actions")>();
  return {
    ...actual,
    simulateCalls: mocks.simulateCalls,
    getGasPrice: mocks.getGasPrice,
    writeContract: mocks.writeContract,
    readContract: mocks.readContract,
  };
});

import { LiquidationBot } from "../../../src/bot.js";
import { MarketsFetchingCooldownMechanism } from "../../../src/utils/cooldownMechanisms.js";

const wNative = "0x5555555555555555555555555555555555555555" as Address;
const collateralToken = "0x1111111111111111111111111111111111111111" as Address;
const oracle = "0x2222222222222222222222222222222222222222" as Address;
const irm = "0x3333333333333333333333333333333333333333" as Address;
const borrower = "0x4444444444444444444444444444444444444444" as Address;
const executor = "0x6666666666666666666666666666666666666666" as Address;
const account = "0x7777777777777777777777777777777777777777" as Address;

const marketParams = {
  loanToken: wNative,
  collateralToken,
  oracle,
  irm,
  lltv: 770000000000000000n,
};

function makePosition(seized = 100n, repaid = 500n) {
  return {
    user: borrower,
    collateral: 1_000n,
    seizableCollateral: seized,
    borrowShares: 500n,
    market: {
      params: marketParams,
      getLiquidationRepaidShares: () => 1n,
      toBorrowAssets: () => repaid,
    },
  } as unknown as AccrualPosition;
}

function makeDataProvider(position: AccrualPosition): DataProvider {
  return {
    fetchMarkets: vi.fn().mockResolvedValue([]),
    fetchLiquidatablePositions: vi.fn().mockResolvedValue({
      liquidatablePositions: [position],
      preLiquidatablePositions: [],
    }),
  };
}

function makeVenue(): LiquidityVenue {
  return {
    supportsRoute: async () => true,
    convert: async (_encoder, toConvert) => ({ ...toConvert, src: toConvert.dst }),
  };
}

function makePricer(): Pricer {
  return {
    price: async () => 1,
  };
}

function makeBot(inputs: {
  shadowMode: boolean;
  onShadowEvent?: (event: unknown) => void;
  position?: AccrualPosition;
}) {
  const client = {
    account: { address: account },
    chain: { id: 999 },
  } as never;

  return new LiquidationBot({
    logTag: "[test shadow]: ",
    chainId: 999,
    client,
    wNative,
    vaultWhitelist: [],
    additionalMarketsWhitelist: [],
    executorAddress: executor,
    treasuryAddress: account,
    dataProvider: makeDataProvider(inputs.position ?? makePosition()),
    liquidityVenues: [makeVenue()],
    pricers: [makePricer()],
    marketsFetchingCooldownMechanism: new MarketsFetchingCooldownMechanism(60 * 60 * 24),
    alwaysRealizeBadDebt: false,
    shadowMode: inputs.shadowMode,
    onShadowEvent: inputs.onShadowEvent,
  });
}

describe("shadow mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.simulateCalls.mockResolvedValue({
      results: [
        { status: "success", result: parseEther("1"), gasUsed: 0n },
        { status: "success", gasUsed: 100_000n, logs: [] },
        { status: "success", result: parseEther("2"), gasUsed: 0n },
      ],
      block: { number: 123n },
      assetChanges: [],
    });
    mocks.getGasPrice.mockResolvedValue(0n);
  });

  it("never sends a transaction and emits exactly one shadow event for a profitable opportunity", async () => {
    const onShadowEvent = vi.fn();
    const bot = makeBot({ shadowMode: true, onShadowEvent });

    await bot.run({ blockNumber: 123n, headAt: "2026-01-01T00:00:00.000Z" });

    expect(mocks.writeContract).not.toHaveBeenCalled();
    expect(mocks.simulateCalls).toHaveBeenCalledTimes(1);
    expect(onShadowEvent).toHaveBeenCalledTimes(1);

    const event = onShadowEvent.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(event).toMatchObject({
      chainId: 999,
      borrower,
      seized: "100",
      repaid: "500",
      estBonusUsd: "1",
      gasUsed: "100000",
      simOk: true,
      simError: null,
      headAt: "2026-01-01T00:00:00.000Z",
    });
    expect(event.marketId).toMatch(/^0x[0-9a-f]{64}$/i);
    expect(event.venue).toEqual(expect.any(String));
    expect(typeof event.ts).toBe("string");
    expect(typeof event.blockNumber).toBe("string");
    expect(typeof event.decisionAt).toBe("string");
    expect(typeof event.simDoneAt).toBe("string");
  });

  it("emits a shadow event for an unprofitable simulation and still never sends", async () => {
    const onShadowEvent = vi.fn();
    const bot = makeBot({ shadowMode: true, onShadowEvent });

    mocks.simulateCalls.mockResolvedValue({
      results: [
        { status: "success", result: parseEther("1"), gasUsed: 0n },
        { status: "success", gasUsed: 100_000n, logs: [] },
        { status: "success", result: parseEther("1"), gasUsed: 0n },
      ],
      block: { number: 124n },
      assetChanges: [],
    });

    await bot.run({ blockNumber: 124n, headAt: "2026-01-01T00:00:01.000Z" });

    expect(mocks.writeContract).not.toHaveBeenCalled();
    expect(onShadowEvent).toHaveBeenCalledTimes(1);
    const event = onShadowEvent.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(event).toMatchObject({
      simOk: true,
      simError: null,
      estBonusUsd: null,
    });
  });

  it("does not emit shadow events in non-shadow mode", async () => {
    const onShadowEvent = vi.fn();
    const bot = makeBot({ shadowMode: false, onShadowEvent });

    await bot.run({ blockNumber: 125n, headAt: "2026-01-01T00:00:02.000Z" });

    expect(onShadowEvent).not.toHaveBeenCalled();
    expect(mocks.writeContract).toHaveBeenCalledTimes(1);
  });
});
