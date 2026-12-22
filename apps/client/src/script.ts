import {
  chainConfigs,
  chainConfig,
  type DataProviderName,
} from "@morpho-blue-liquidation-bot/config";
import {
  createDataProviders,
  type DataProvider,
} from "@morpho-blue-liquidation-bot/data-providers";

import { startHealthServer } from "./health";
import { ShadowEventSink } from "./shadow/sink";
import type { ShadowEvent } from "./shadow/types";
import { parseOnlyChainIds, requireShadowMode } from "./utils/runtimeEnv";

import { launchBot } from ".";

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

async function run() {
  let onlyChainIds: number[] | undefined;
  try {
    requireShadowMode(process.env.SHADOW_MODE);
    onlyChainIds = parseOnlyChainIds(process.env.ONLY_CHAIN_IDS);
  } catch (error) {
    console.error("[startup] Refusing to start:", error);
    process.exit(1);
  }

  const chainIds = Object.keys(chainConfigs)
    .map((config) => Number(config))
    .filter((chainId) => onlyChainIds === undefined || onlyChainIds.includes(chainId));

  const configs = chainIds
    .map((chainId) => {
      try {
        return chainConfig(chainId);
      } catch (error) {
        console.error(`Failed to load config for chain ${chainId}:`, error);
        return undefined;
      }
    })
    .filter((config) => config !== undefined);

  if (configs.length === 0) {
    console.error(
      `[startup] No chain configurations loaded (ONLY_CHAIN_IDS=${process.env.ONLY_CHAIN_IDS ?? "unset"})`,
    );
    process.exit(1);
  }

  console.log(
    `${configs.length} chain configuration(s) loaded: ${configs
      .map((config) => config.chainId)
      .join(", ")}`,
  );

  const shadowSink = new ShadowEventSink({
    logTag: "[shadow-sink]: ",
    databaseUrl: process.env.DATABASE_URL,
  });
  shadowSink.start();

  process.once("SIGTERM", () => {
    void shadowSink.close().finally(() => process.exit(0));
  });
  process.once("SIGINT", () => {
    void shadowSink.close().finally(() => process.exit(0));
  });

  // Group chains by data provider name
  const chainsByProvider = new Map<DataProviderName, number[]>();
  for (const config of configs) {
    const existing = chainsByProvider.get(config.dataProvider) ?? [];
    existing.push(config.chainId);
    chainsByProvider.set(config.dataProvider, existing);
  }

  // Create data providers (one per provider type, shared across chains)
  const providersByChain = new Map<number, DataProvider>();
  for (const [providerName, chainIdsForProvider] of chainsByProvider) {
    const providers = await createDataProviders(providerName, chainIdsForProvider);
    for (const [chainId, provider] of providers) {
      providersByChain.set(chainId, provider);
    }
  }

  try {
    await startHealthServer();
  } catch (err) {
    console.error("Failed to start health server:", err);
  }

  const onShadowEvent = (event: ShadowEvent) => {
    shadowSink.record(event);
  };

  for (const config of configs) {
    const dataProvider = providersByChain.get(config.chainId);
    if (!dataProvider) {
      console.error(`No data provider for chain ${config.chainId}, skipping`);
      continue;
    }
    try {
      launchBot(config, dataProvider, {
        shadowMode: true,
        onShadowEvent,
      });
    } catch (err) {
      console.error(`Failed to launch bot for chain ${config.chainId}:`, err);
    }
  }
}

void run();
