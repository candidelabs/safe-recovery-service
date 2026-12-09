import {BigNumber, ethers} from "ethers";
import {parseUnits} from "ethers/lib/utils";
import {scaleBigNumber, scientificToRealNumber, trimDecimalOverflow} from "../utils";
import {Network} from "../models/network";
import logger from "../utils/logger";

const log = logger.child({ component: "gas-price" });

const polygonGasStationChains = new Set([137, 80002]);

/** Blocks of `eth_feeHistory` sampled for the tip. */
export const FEE_HISTORY_BLOCK_COUNT = 10;

/** Tip percentile read from each sampled block: above its median transaction, below its pricey tail. */
export const FEE_HISTORY_REWARD_PERCENTILE = 60;

/**
 * Fewest sampled blocks with transactions for their tips to count. On a quiet chain the window may hold
 * only this service's own last transaction, whose tip (already scaled up) would then set the next one's.
 */
export const MIN_TIP_SAMPLES = 5;

/**
 * Lowest tip, in wei (0.0001 gwei). A chain whose node suggests no tip would otherwise get 0, which the
 * chain executor's replacements (+12.5 % each) can never raise.
 */
export const MIN_PRIORITY_FEE_PER_GAS = BigNumber.from(100_000);

type Fees = [BigNumber, BigNumber, BigNumber];

const max = (a: BigNumber, b: BigNumber) => (a.gte(b) ? a : b);

/** Median of a non-empty list; the mean of the two middle values on an even count. */
const median = (values: BigNumber[]) => {
  const sorted = [...values].sort((a, b) => (a.lt(b) ? -1 : a.gt(b) ? 1 : 0));
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : sorted[middle - 1].add(sorted[middle]).div(2);
};

/** [baseFee, maxFeePerGas, maxPriorityFeePerGas]: the tip floored, the max fee twice the base fee plus the tip. */
const feesFrom = (baseFee: BigNumber, tip: BigNumber): Fees => {
  const maxPriorityFeePerGas = max(tip, MIN_PRIORITY_FEE_PER_GAS);
  return [baseFee, baseFee.mul(2).add(maxPriorityFeePerGas), maxPriorityFeePerGas];
};

export class GasPriceEstimator {
  private static _instance: GasPriceEstimator | null = null;

  private constructor() {
    //
  }

  public static instance(): GasPriceEstimator {
    if (!GasPriceEstimator._instance) {
      GasPriceEstimator._instance = new GasPriceEstimator();
    }
    return GasPriceEstimator._instance;
  }

  private async _fetchFromPolygonGasStation(testnet: boolean): Promise<Fees> {
    const uri = !testnet ? "https://gasstation.polygon.technology/v2" : "https://gasstation.polygon.technology/amoy";
    const response = await fetch(uri);
    const gasFees = await response.json();
    //
    const estimatedBaseFee = trimDecimalOverflow(scientificToRealNumber(gasFees["estimatedBaseFee"]), 9);
    const estimatedMaxFee = trimDecimalOverflow(scientificToRealNumber(gasFees["fast"]["maxFee"]), 9);
    const estimatedMaxPriorityFee = trimDecimalOverflow(scientificToRealNumber(gasFees["fast"]["maxPriorityFee"]), 9);
    //
    const baseFee = parseUnits(estimatedBaseFee, "gwei");
    const maxFeePerGas = parseUnits(estimatedMaxFee, "gwei");
    const maxPriorityFeePerGas = parseUnits(estimatedMaxPriorityFee, "gwei");
    return [baseFee, maxFeePerGas, maxPriorityFeePerGas];
  }

  /**
   * The chain's own fees, no third-party API. The base fee is the next block's (the trailing entry of
   * `baseFeePerGas`). The tip is the median of the sampled blocks' tips, so one large tip cannot move it,
   * floored at the node's `eth_maxPriorityFeePerGas`; the node's suggestion alone when fewer than
   * MIN_TIP_SAMPLES blocks had transactions.
   */
  private async _fetchFromFeeHistory(provider: ethers.providers.JsonRpcProvider): Promise<Fees> {
    const [history, suggestedTip] = await Promise.all([
      provider.send("eth_feeHistory", [ethers.utils.hexValue(FEE_HISTORY_BLOCK_COUNT), "latest", [FEE_HISTORY_REWARD_PERCENTILE]]),
      this._fetchSuggestedTip(provider),
    ]);
    const baseFees: string[] = history?.baseFeePerGas ?? [];
    if (baseFees.length === 0) throw new Error("eth_feeHistory returned no baseFeePerGas");
    const baseFee = BigNumber.from(baseFees[baseFees.length - 1]);
    // An empty block reports a 0 tip at every percentile: no data, not a going rate of 0.
    const tips = (history?.reward ?? [])
      .map((blockRewards: string[] | undefined) => BigNumber.from(blockRewards?.[0] ?? 0))
      .filter((tip: BigNumber) => tip.gt(0));
    const tip = tips.length >= MIN_TIP_SAMPLES ? max(median(tips), suggestedTip) : suggestedTip;
    return feesFrom(baseFee, tip);
  }

  /** Without `eth_feeHistory`: the latest block's base fee and the node's suggested tip. */
  private async _fetchFromLatestBlock(provider: ethers.providers.JsonRpcProvider): Promise<Fees> {
    const [block, suggestedTip] = await Promise.all([provider.getBlock("latest"), this._fetchSuggestedTip(provider)]);
    if (block.baseFeePerGas == null) throw new Error("The latest block has no base fee: the network does not support EIP-1559");
    return feesFrom(block.baseFeePerGas, suggestedTip);
  }

  /** The node's own tip suggestion; 0 when the node does not support `eth_maxPriorityFeePerGas`. */
  private async _fetchSuggestedTip(provider: ethers.providers.JsonRpcProvider): Promise<BigNumber> {
    try {
      return BigNumber.from(await provider.send("eth_maxPriorityFeePerGas", []));
    } catch (error) {
      log.debug({ err: error }, "eth_maxPriorityFeePerGas unavailable, using no suggested tip");
      return BigNumber.from(0);
    }
  }

  private async _fetchFromChain(chainId: number, provider: ethers.providers.JsonRpcProvider): Promise<Fees> {
    try {
      return await this._fetchFromFeeHistory(provider);
    } catch (error) {
      log.warn({ chainId, err: error }, "fee history estimate failed, using the latest block");
      return this._fetchFromLatestBlock(provider);
    }
  }

  /**
   * [baseFee, maxFeePerGas, maxPriorityFeePerGas] of the chain, each scaled by scaleFactor: from the Polygon
   * gas station on Polygon and Amoy, from the chain's own fee history elsewhere.
   */
  public async estimate(chainId: number, scaleFactor: number): Promise<Fees> {
    let fees: Fees;
    if (polygonGasStationChains.has(chainId)) {
      fees = await this._fetchFromPolygonGasStation(chainId === 80002);
    } else {
      const network = Network.instances.get(chainId.toString());
      if (!network) throw new Error(`No network with chain id ${chainId}`);
      fees = await this._fetchFromChain(chainId, network.jsonRPCProvider);
    }
    return fees.map((fee) => scaleBigNumber(fee, scaleFactor)) as Fees;
  }

}
