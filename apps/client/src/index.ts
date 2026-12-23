import {
  MARKETS_FETCHING_COOLDOWN_PERIOD,
  POSITION_LIQUIDATION_COOLDOWN_ENABLED,
  POSITION_LIQUIDATION_COOLDOWN_PERIOD,
  ALWAYS_REALIZE_BAD_DEBT,
  type ChainConfig,
} from "@morpho-blue-liquidation-bot/config";
import type { DataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import { createLiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import { createPricer } from "@morpho-blue-liquidation-bot/pricers";
import { createWalletClient, Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { watchBlocks } from "viem/actions";

import { LiquidationBot, type LiquidationBotInputs } from "./bot";
import { startHeadWatcher } from "./headWatcher";
import type { HeadContext, ShadowEvent } from "./shadow/types";
import {
  MarketsFetchingCooldownMechanism,
  PositionLiquidationCooldownMechanism,
} from "./utils/cooldownMechanisms";
import { createRateLimitedFetch } from "./utils/rateLimitedFetch";

export interface LaunchBotOptions {
  shadowMode?: boolean;
  onShadowEvent?: (event: ShadowEvent) => void;
}

export const launchBot = (
  config: ChainConfig,
  dataProvider: DataProvider,
  options: LaunchBotOptions = {},
) => {
  const logTag = `[${config.chain.name} client]: `;
  console.log(`${logTag}Starting up`);

  const transport = http(config.rpcUrl, {
    fetchFn: config.rpcRateLimit ? createRateLimitedFetch(config.rpcRateLimit) : undefined,
  });

  const client = createWalletClient({
    chain: config.chain,
    transport,
    account: privateKeyToAccount(config.liquidationPrivateKey),
  });

  // LIQUIDITY VENUES
  const liquidityVenues = config.liquidityVenues.map((liquidityVenueName) =>
    createLiquidityVenue(liquidityVenueName),
  );

  // PRICERS
  const pricers = config.pricers
    ? config.pricers.map((pricerName) => createPricer(pricerName))
    : undefined;

  // FlASHBOTS

  let flashbotAccount = undefined;
  if (config.useFlashbots) {
    const flashbotsPrivateKey = process.env.FLASHBOTS_PRIVATE_KEY;

    if (flashbotsPrivateKey === undefined) {
      throw new Error(`${logTag} FLASHBOTS_PRIVATE_KEY is not set`);
    }

    flashbotAccount = privateKeyToAccount(process.env.FLASHBOTS_PRIVATE_KEY as Hex);
  }

  let positionLiquidationCooldownMechanism = undefined;
  if (POSITION_LIQUIDATION_COOLDOWN_ENABLED) {
    positionLiquidationCooldownMechanism = new PositionLiquidationCooldownMechanism(
      POSITION_LIQUIDATION_COOLDOWN_PERIOD,
    );
  }

  const marketsFetchingCooldownMechanism = new MarketsFetchingCooldownMechanism(
    MARKETS_FETCHING_COOLDOWN_PERIOD,
  );

  const inputs: LiquidationBotInputs = {
    logTag,
    chainId: config.chainId,
    client,
    wNative: config.wNative,
    vaultWhitelist: config.vaultWhitelist,
    additionalMarketsWhitelist: config.additionalMarketsWhitelist,
    executorAddress: config.executorAddress,
    treasuryAddress: config.treasuryAddress ?? client.account.address,
    dataProvider,
    liquidityVenues,
    pricers,
    marketsFetchingCooldownMechanism,
    positionLiquidationCooldownMechanism,
    flashbotAccount,
    alwaysRealizeBadDebt: ALWAYS_REALIZE_BAD_DEBT,
    shadowMode: options.shadowMode,
    onShadowEvent: options.onShadowEvent,
  };

  const bot = new LiquidationBot(inputs);

  const blockInterval = config.blockInterval ?? 1;
  let count = 0;
  let running = false;
  let pendingHead: HeadContext | undefined;
  let coalescedHeads = 0;

  const runBot = (head?: HeadContext) => {
    running = true;
    bot
      .run(head)
      .catch((e: unknown) => {
        console.error(`${logTag} uncaught error in bot.run():`, e);
      })
      .finally(() => {
        running = false;
        const nextHead = pendingHead;
        pendingHead = undefined;
        if (nextHead !== undefined) runBot(nextHead);
      });
  };

  const processHead = (head?: HeadContext) => {
    if (count % blockInterval === 0) {
      if (running) {
        if (pendingHead !== undefined) coalescedHeads += 1;
        pendingHead = head;
        if (coalescedHeads > 0 && coalescedHeads % 100 === 0) {
          console.warn(`${logTag}bot.run still busy; coalesced ${coalescedHeads} head(s)`);
        }
      } else {
        runBot(head);
      }
    }
    count++;
  };

  if (config.headWatcherUrls && config.headWatcherUrls.length > 0) {
    startHeadWatcher({
      urls: config.headWatcherUrls,
      logTag,
      onHead: (head) => {
        processHead(head);
      },
    });
  } else {
    const startWatching = () => {
      watchBlocks(client, {
        onBlock: (block) => {
          processHead({
            blockNumber: block.number,
            headAt: new Date().toISOString(),
            source: "http-poll",
          });
        },
        onError: (error) => {
          const retryDelay = config.watchBlocksRetryDelayMs ?? 5_000;
          console.error(
            `${logTag} watchBlocks error, restarting watcher in ${retryDelay}ms:`,
            error,
          );
          setTimeout(startWatching, retryDelay);
        },
      });
    };

    startWatching();
  }
};
