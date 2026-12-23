import { chainConfigs } from "@morpho-blue-liquidation-bot/config";
import type { DataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import type { LiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import {
  AccrualPosition,
  ChainAddresses,
  getChainAddresses,
  type IMarketParams,
  type Market,
  MarketUtils,
  PreLiquidationPosition,
} from "@morpho-org/blue-sdk";
import { executorAbi } from "executooor-viem";
import {
  decodeEventLog,
  erc20Abi,
  formatUnits,
  getAddress,
  LocalAccount,
  maxUint256,
  parseUnits,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type Transport,
  type WalletClient,
} from "viem";
import {
  getBlockNumber,
  getGasPrice,
  readContract,
  simulateCalls,
  writeContract,
} from "viem/actions";

import { morphoBlueAbi } from "./abis/morpho/morphoBlue.js";
import type { HeadContext, ShadowEvent } from "./shadow/types.js";
import {
  MarketsFetchingCooldownMechanism,
  PositionLiquidationCooldownMechanism,
} from "./utils/cooldownMechanisms.js";
import { fetchWhitelistedVaults } from "./utils/fetch-whitelisted-vaults.js";
import { Flashbots } from "./utils/flashbots.js";
import { LiquidationEncoder } from "./utils/LiquidationEncoder.js";
import { DEFAULT_LIQUIDATION_BUFFER_BPS, WAD, wMulDown } from "./utils/maths.js";

export interface LiquidationBotInputs {
  logTag: string;
  chainId: number;
  client: WalletClient<Transport, Chain, Account>;
  wNative: Address;
  vaultWhitelist: Address[] | "morpho-api";
  additionalMarketsWhitelist: Hex[];
  executorAddress: Address;
  treasuryAddress: Address;
  dataProvider: DataProvider;
  liquidityVenues: LiquidityVenue[];
  alwaysRealizeBadDebt: boolean;
  pricers?: Pricer[];
  positionLiquidationCooldownMechanism?: PositionLiquidationCooldownMechanism;
  marketsFetchingCooldownMechanism: MarketsFetchingCooldownMechanism;
  flashbotAccount?: LocalAccount;
  shadowMode?: boolean;
  onShadowEvent?: (event: ShadowEvent) => void;
}

interface HandleTxContext {
  head?: HeadContext;
  marketId: Hex;
  borrower: Address;
  seized: bigint;
  venue: string | null;
  market?: Market;
}

export class LiquidationBot {
  private logTag: string;
  private chainId: number;
  private client: WalletClient<Transport, Chain, Account>;
  private chainAddresses: ChainAddresses;
  private wNative: Address;
  private vaultWhitelist: Address[] | "morpho-api";
  private additionalMarketsWhitelist: Hex[];
  private executorAddress: Address;
  private treasuryAddress: Address;
  private dataProvider: DataProvider;
  private liquidityVenues: LiquidityVenue[];
  private pricers?: Pricer[];
  private positionLiquidationCooldownMechanism?: PositionLiquidationCooldownMechanism;
  private marketsFetchingCooldownMechanism: MarketsFetchingCooldownMechanism;
  private flashbotAccount?: LocalAccount;
  private coveredMarkets: Hex[];
  private alwaysRealizeBadDebt: boolean;
  private shadowMode: boolean;
  private onShadowEvent?: (event: ShadowEvent) => void;

  constructor(inputs: LiquidationBotInputs) {
    this.logTag = inputs.logTag;
    this.chainId = inputs.chainId;
    this.client = inputs.client;
    this.chainAddresses = getChainAddresses(inputs.chainId);
    this.wNative = inputs.wNative;
    this.vaultWhitelist = inputs.vaultWhitelist;
    this.additionalMarketsWhitelist = inputs.additionalMarketsWhitelist;
    this.executorAddress = inputs.executorAddress;
    this.treasuryAddress = inputs.treasuryAddress;
    this.dataProvider = inputs.dataProvider;
    this.liquidityVenues = inputs.liquidityVenues;
    this.pricers = inputs.pricers;
    this.positionLiquidationCooldownMechanism = inputs.positionLiquidationCooldownMechanism;
    this.marketsFetchingCooldownMechanism = inputs.marketsFetchingCooldownMechanism;
    this.flashbotAccount = inputs.flashbotAccount;
    this.coveredMarkets = [];
    this.alwaysRealizeBadDebt = inputs.alwaysRealizeBadDebt;
    this.shadowMode = inputs.shadowMode ?? false;
    this.onShadowEvent = inputs.onShadowEvent;
  }

  async run(head?: HeadContext) {
    await this.fetchMarkets();

    const { liquidatablePositions, preLiquidatablePositions } =
      await this.dataProvider.fetchLiquidatablePositions(this.client, this.coveredMarkets, {
        positionFilter: (marketId, user) => !this.isOnCooldown(marketId, user),
      });

    await Promise.all([
      ...liquidatablePositions.map((position) => this.liquidate(position, head)),
      ...preLiquidatablePositions.map((position) => this.preLiquidate(position, head)),
    ]);
  }

  private async liquidate(position: AccrualPosition, head?: HeadContext) {
    const marketParams = position.market.params;
    const seizableCollateral = position.seizableCollateral ?? 0n;
    const badDebtPosition = seizableCollateral === position.collateral;

    if (!this.checkCooldown(MarketUtils.getMarketId(marketParams), position.user)) return;

    const { client, executorAddress } = this;

    const encoder = new LiquidationEncoder(executorAddress, client);

    const conversion = await this.convertCollateralToLoan(
      marketParams,
      this.decreaseSeizableCollateral(seizableCollateral, badDebtPosition),
      encoder,
    );
    if (!conversion.converted) return;

    encoder.erc20Approve(marketParams.loanToken, this.chainAddresses.morpho, maxUint256);

    encoder.morphoBlueLiquidate(
      this.chainAddresses.morpho,
      {
        loanToken: marketParams.loanToken,
        collateralToken: marketParams.collateralToken,
        oracle: marketParams.oracle,
        irm: marketParams.irm,
        lltv: BigInt(marketParams.lltv),
      },
      position.user,
      seizableCollateral,
      0n,
      encoder.flush(),
    );
    encoder.erc20Skim(marketParams.loanToken, this.treasuryAddress);

    const calls = encoder.flush();

    try {
      const marketId = MarketUtils.getMarketId(marketParams);
      const success = await this.handleTx(encoder, calls, marketParams, badDebtPosition, {
        head,
        marketId,
        borrower: position.user,
        seized: seizableCollateral,
        venue: conversion.venues.length > 0 ? conversion.venues.join("+") : null,
        market: position.market,
      });

      if (!this.shadowMode) {
        if (success) console.log(`${this.logTag}Liquidated ${position.user} on ${marketId}`);
        else
          console.log(`${this.logTag}ℹ️ Skipped ${position.user} on ${marketId} (not profitable)`);
      }
    } catch (error) {
      console.error(
        `${this.logTag}Failed to liquidate ${position.user} on ${MarketUtils.getMarketId(marketParams)}`,
        error,
      );
    }
  }

  private async preLiquidate(position: PreLiquidationPosition, head?: HeadContext) {
    const marketParams = position.market.params;
    const seizableCollateral = this.decreaseSeizableCollateral(
      position.seizableCollateral ?? 0n,
      false,
    );

    if (!this.checkCooldown(MarketUtils.getMarketId(marketParams), position.user)) return;

    const { client, executorAddress } = this;

    const encoder = new LiquidationEncoder(executorAddress, client);

    const conversion = await this.convertCollateralToLoan(
      marketParams,
      seizableCollateral,
      encoder,
    );
    if (!conversion.converted) return;

    encoder.erc20Approve(marketParams.loanToken, position.preLiquidation, maxUint256);

    encoder.preLiquidate(
      position.preLiquidation,
      position.user,
      seizableCollateral,
      0n,
      encoder.flush(),
    );
    encoder.erc20Skim(marketParams.loanToken, this.treasuryAddress);

    const calls = encoder.flush();

    try {
      const marketId = MarketUtils.getMarketId(marketParams);
      const success = await this.handleTx(encoder, calls, marketParams, false, {
        head,
        marketId,
        borrower: position.user,
        seized: seizableCollateral,
        venue: conversion.venues.length > 0 ? conversion.venues.join("+") : null,
        market: position.market,
      });

      if (!this.shadowMode) {
        if (success) console.log(`${this.logTag}Pre-liquidated ${position.user} on ${marketId}`);
        else
          console.log(`${this.logTag}ℹ️ Skipped ${position.user} on ${marketId} (not profitable)`);
      }
    } catch (error) {
      console.error(
        `${this.logTag}Failed to pre-liquidate ${position.user} on ${MarketUtils.getMarketId(marketParams)}`,
        error,
      );
    }
  }

  private async handleTx(
    encoder: LiquidationEncoder,
    calls: Hex[],
    marketParams: IMarketParams,
    badDebtPosition: boolean,
    context: HandleTxContext,
  ) {
    const functionData = {
      abi: executorAbi,
      functionName: "exec_606BaXt",
      args: [calls],
    } as const;

    const decisionAt = new Date().toISOString();
    const [{ results, block }, gasPrice] = await Promise.all([
      simulateCalls(this.client, {
        account: this.client.account.address,
        calls: [
          {
            to: marketParams.loanToken,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [this.client.account.address],
          },
          { to: encoder.address, ...functionData },
          {
            to: marketParams.loanToken,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [this.client.account.address],
          },
        ],
      }),
      getGasPrice(this.client),
    ]);
    const simDoneAt = new Date().toISOString();

    const simResult = results[1];
    const simOk = simResult.status === "success";
    const simError = simOk
      ? null
      : simResult.error instanceof Error
        ? simResult.error.message
        : String(simResult.error);
    const repaid = this.extractRepaidAssets(simResult.logs, context);
    const headAt = context.head?.headAt ?? decisionAt;
    const blockNumber = context.head?.blockNumber ?? block.number ?? 0n;

    const emitShadow = (estBonusUsd: string | null) => {
      if (!this.shadowMode) return;
      this.emitShadowEvent({
        ts: new Date().toISOString(),
        blockNumber: blockNumber.toString(),
        chainId: this.chainId,
        marketId: context.marketId,
        borrower: context.borrower,
        seized: context.seized.toString(),
        repaid: repaid.toString(),
        estBonusUsd,
        venue: context.venue,
        gasUsed: simResult.gasUsed.toString(),
        simOk,
        simError,
        headAt,
        decisionAt,
        simDoneAt,
      });
    };

    if (!simOk) {
      console.warn(`${this.logTag}Transaction failed in simulation: ${simError}`);
      emitShadow(null);
      return false;
    }

    const profitResult = await this.evaluateProfit(
      marketParams.loanToken,
      {
        beforeTx: results[0].result,
        afterTx: results[2].result,
      },
      {
        used: simResult.gasUsed,
        price: gasPrice,
      },
      badDebtPosition,
    );

    if (this.shadowMode) {
      emitShadow(profitResult.profitUsd === undefined ? null : String(profitResult.profitUsd));
      return profitResult.profitable;
    }

    if (!profitResult.profitable) return false;

    // TX EXECUTION

    if (this.flashbotAccount) {
      const signedBundle = await Flashbots.signBundle([
        {
          transaction: { to: encoder.address, ...functionData },
          client: this.client,
        },
      ]);

      await Flashbots.sendRawBundle(
        signedBundle,
        (await getBlockNumber(this.client)) + 1n,
        this.flashbotAccount,
      );
      return true;
    } else {
      await writeContract(this.client, { address: encoder.address, ...functionData });
    }

    return true;
  }

  private async convertCollateralToLoan(
    marketParams: IMarketParams,
    seizableCollateral: bigint,
    encoder: LiquidationEncoder,
  ): Promise<{ converted: boolean; venues: string[] }> {
    let toConvert = {
      src: getAddress(marketParams.collateralToken),
      dst: getAddress(marketParams.loanToken),
      srcAmount: seizableCollateral,
    };
    const venues: string[] = [];

    for (const venue of this.liquidityVenues) {
      try {
        if (await venue.supportsRoute(encoder, toConvert.src, toConvert.dst)) {
          const previous = toConvert;
          const next = await venue.convert(encoder, toConvert);
          if (
            next.src !== previous.src ||
            next.dst !== previous.dst ||
            next.srcAmount !== previous.srcAmount
          ) {
            venues.push(venue.constructor?.name || "unknown");
          }
          toConvert = next;
        }
      } catch (error) {
        console.error(`${this.logTag}Error converting ${toConvert.src} to ${toConvert.dst}`, error);
        continue;
      }

      if (toConvert.src === toConvert.dst) return { converted: true, venues };
    }

    return { converted: false, venues };
  }

  private extractRepaidAssets(
    logs:
      | readonly {
          address: Address;
          data: Hex;
          topics: readonly Hex[];
        }[]
      | undefined,
    context: HandleTxContext,
  ): bigint {
    if (logs) {
      for (const log of logs) {
        if (log.address.toLowerCase() !== this.chainAddresses.morpho.toLowerCase()) continue;
        try {
          const decoded = decodeEventLog({
            abi: morphoBlueAbi,
            eventName: "Liquidate",
            data: log.data,
            topics: [...log.topics] as [Hex, ...Hex[]],
          });
          if (decoded.eventName === "Liquidate") return decoded.args.repaidAssets;
        } catch {
          // Ignore unrelated or undecodable logs.
        }
      }
    }

    try {
      if (context.market) {
        const repaidShares = context.market.getLiquidationRepaidShares(context.seized);
        if (repaidShares !== undefined) {
          return context.market.toBorrowAssets(repaidShares, "Up");
        }
      }
    } catch {
      // Fall back to zero if the market snapshot cannot be used.
    }

    return 0n;
  }

  private emitShadowEvent(event: ShadowEvent) {
    if (!this.onShadowEvent) return;
    try {
      this.onShadowEvent(event);
    } catch (error) {
      console.error(`${this.logTag}Shadow event callback failed:`, error);
    }
  }

  private async price(asset: Address, amount: bigint, pricers: Pricer[]) {
    let price: number | undefined = undefined;

    for (const pricer of pricers) {
      price = await pricer.price(this.client, asset);
      if (price !== undefined) break;
    }

    if (price === undefined) return undefined;

    const decimals =
      asset === this.wNative
        ? 18
        : await readContract(this.client, {
            address: asset,
            abi: erc20Abi,
            functionName: "decimals",
          });

    return parseFloat(formatUnits(amount, decimals)) * price;
  }

  private async evaluateProfit(
    loanAsset: Address,
    loanAssetBalance: {
      beforeTx: bigint | undefined;
      afterTx: bigint | undefined;
    },
    gas: {
      used: bigint;
      price: bigint;
    },
    badDebtPosition: boolean,
  ): Promise<{ profitable: boolean; profitUsd?: number }> {
    const forcedBadDebt = this.alwaysRealizeBadDebt && badDebtPosition;

    if (this.pricers === undefined || this.pricers.length === 0) {
      return { profitable: true };
    }

    if (loanAssetBalance.beforeTx === undefined || loanAssetBalance.afterTx === undefined) {
      return { profitable: forcedBadDebt };
    }

    const loanAssetProfit = loanAssetBalance.afterTx - loanAssetBalance.beforeTx;
    if (loanAssetProfit <= 0n) return { profitable: forcedBadDebt };

    const [loanAssetProfitUsd, gasUsedUsd] = await Promise.all([
      this.price(loanAsset, loanAssetProfit, this.pricers),
      this.price(this.wNative, gas.used * gas.price, this.pricers),
    ]);

    if (loanAssetProfitUsd === undefined || gasUsedUsd === undefined) {
      return { profitable: forcedBadDebt };
    }

    const profitUsd = loanAssetProfitUsd - gasUsedUsd;
    return { profitable: forcedBadDebt || profitUsd > 0, profitUsd };
  }

  private decreaseSeizableCollateral(seizableCollateral: bigint, badDebtPosition: boolean) {
    if (badDebtPosition) return seizableCollateral;

    const liquidationBufferBps =
      chainConfigs[this.chainId]?.options.liquidationBufferBps ?? DEFAULT_LIQUIDATION_BUFFER_BPS;

    return wMulDown(seizableCollateral, WAD - parseUnits(liquidationBufferBps.toString(), 14));
  }

  private isOnCooldown(marketId: Hex, account: Address) {
    return (
      this.positionLiquidationCooldownMechanism?.isPositionCoolingDown(marketId, account) ?? false
    );
  }

  private checkCooldown(marketId: Hex, account: Address) {
    if (
      this.positionLiquidationCooldownMechanism !== undefined &&
      !this.positionLiquidationCooldownMechanism.isPositionReady(marketId, account)
    ) {
      return false;
    }
    return true;
  }

  private async fetchMarkets() {
    if (!this.marketsFetchingCooldownMechanism.isFetchingReady()) return;

    if (this.vaultWhitelist === "morpho-api")
      this.vaultWhitelist = await fetchWhitelistedVaults(this.chainId);

    const vaultWhitelist = this.vaultWhitelist;
    console.log(`${this.logTag}📝 Watching markets in the following vaults:`, vaultWhitelist);

    const whitelistedMarketsFromVaults = await this.dataProvider.fetchMarkets(
      this.client,
      vaultWhitelist,
    );

    this.coveredMarkets = [...whitelistedMarketsFromVaults, ...this.additionalMarketsWhitelist];
  }
}
