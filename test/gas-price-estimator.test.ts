import {BigNumber, ethers} from "ethers";
import {Network} from "../src/models/network";
import {
  FEE_HISTORY_BLOCK_COUNT,
  FEE_HISTORY_REWARD_PERCENTILE,
  GasPriceEstimator,
  MIN_PRIORITY_FEE_PER_GAS,
  MIN_TIP_SAMPLES,
} from "../src/services/gas-price-estimator.service";
import {populateTxGasPricesAndLimits} from "../src/utils/utilities";

// The fees of the transactions the service sends (src/services/gas-price-estimator.service.ts), against a fake
// JSON-RPC provider: no chain, no third-party gas API.

// Every log line, as {level, bindings of the child logger, fields, message}.
const mockLogLines: {level: string, bindings: Record<string, unknown>, fields: Record<string, unknown>, message?: string}[] = [];
jest.mock("../src/utils/logger", () => {
  const make = (bindings: Record<string, unknown>): unknown => {
    const write = (level: string) => (fields: Record<string, unknown> | string, message?: string) => {
      mockLogLines.push(typeof fields === "string" ? {level, bindings, fields: {}, message: fields} : {level, bindings, fields, message});
    };
    return {
      child: (more: Record<string, unknown>) => make({...bindings, ...more}),
      trace: write("trace"), debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error"), fatal: write("fatal"),
      flush: () => undefined,
    };
  };
  return {__esModule: true, default: make({})};
});

const CHAIN_ID = 20310;
const gwei = (value: string) => ethers.utils.parseUnits(value, "gwei");
const hex = (value: BigNumber) => ethers.utils.hexValue(value);

class FakeProvider {
  readonly calls: string[] = [];
  feeHistoryParams?: unknown[];
  /** One entry per sampled block plus the next block's, as `eth_feeHistory` answers. */
  baseFees: BigNumber[] = Array(FEE_HISTORY_BLOCK_COUNT + 1).fill(gwei("20"));
  /** Each sampled block's tip at the requested percentile; 0 for an empty block. */
  tips: BigNumber[] = Array(FEE_HISTORY_BLOCK_COUNT).fill(gwei("2"));
  suggestedTip: BigNumber | Error = gwei("1");
  feeHistoryError?: Error;
  feeHistoryAnswer?: unknown;
  latestBaseFee?: BigNumber = gwei("3");

  async send(method: string, params: unknown[]) {
    this.calls.push(method);
    if (method === "eth_feeHistory") {
      this.feeHistoryParams = params;
      if (this.feeHistoryError) throw this.feeHistoryError;
      if (this.feeHistoryAnswer !== undefined) return this.feeHistoryAnswer;
      return {
        oldestBlock: "0x1",
        baseFeePerGas: this.baseFees.map(hex),
        gasUsedRatio: this.tips.map((tip) => (tip.isZero() ? 0 : 0.01)),
        reward: this.tips.map((tip) => [hex(tip)]),
      };
    }
    if (method === "eth_maxPriorityFeePerGas") {
      if (this.suggestedTip instanceof Error) throw this.suggestedTip;
      return hex(this.suggestedTip);
    }
    throw new Error(`unexpected ${method}`);
  }

  async getBlock(tag: string) {
    this.calls.push(`getBlock:${tag}`);
    return {number: 1, baseFeePerGas: this.latestBaseFee};
  }

  async estimateGas() {
    return BigNumber.from(100_000);
  }

  async getTransactionCount() {
    return 7;
  }

  async getFeeData(): Promise<never> {
    throw new Error("getFeeData answers a fixed 1.5 gwei tip and must not be used");
  }
}

const providers = new Map<string, FakeProvider>();
const fetchSpy = jest.spyOn(global, "fetch");

beforeEach(() => {
  mockLogLines.length = 0;
  providers.clear();
  fetchSpy.mockReset();
  fetchSpy.mockRejectedValue(new Error("no third-party gas API expected"));
  jest.spyOn(Network.instances, "get").mockImplementation((id: string) => {
    const provider = providers.get(id);
    return provider ? ({chainId: Number(id), jsonRPCProvider: provider} as unknown as Network) : undefined;
  });
});

const chain = (chainId = CHAIN_ID) => {
  const provider = new FakeProvider();
  providers.set(chainId.toString(), provider);
  return provider;
};

const estimate = (chainId = CHAIN_ID, scaleFactor = 1) => GasPriceEstimator.instance().estimate(chainId, scaleFactor);
const asStrings = (fees: BigNumber[]) => fees.map((fee) => fee.toString());
const expectFees = (fees: BigNumber[], baseFee: BigNumber, maxFeePerGas: BigNumber, maxPriorityFeePerGas: BigNumber) =>
  expect(asStrings(fees)).toEqual(asStrings([baseFee, maxFeePerGas, maxPriorityFeePerGas]));

describe("fee history", () => {
  test("the tip is the median of the sampled tips, the max fee twice the next base fee plus the tip", async () => {
    const provider = chain();
    provider.baseFees = [...Array(FEE_HISTORY_BLOCK_COUNT).fill(gwei("10")), gwei("20")];
    provider.tips = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((tip) => gwei(tip.toString()));
    expectFees(await estimate(), gwei("20"), gwei("45.5"), gwei("5.5"));
    expect(provider.feeHistoryParams).toEqual([ethers.utils.hexValue(FEE_HISTORY_BLOCK_COUNT), "latest", [FEE_HISTORY_REWARD_PERCENTILE]]);
    expect(provider.calls.sort()).toEqual(["eth_feeHistory", "eth_maxPriorityFeePerGas"]);
  });

  test("one large tip does not move the median", async () => {
    const provider = chain();
    provider.tips = [...Array(FEE_HISTORY_BLOCK_COUNT - 1).fill(gwei("2")), gwei("500")];
    expect((await estimate())[2].toString()).toBe(gwei("2").toString());
  });

  test("the node's suggestion floors the sampled median", async () => {
    const provider = chain();
    provider.tips = Array(FEE_HISTORY_BLOCK_COUNT).fill(gwei("0.0001"));
    provider.suggestedTip = gwei("0.001");
    expect((await estimate())[2].toString()).toBe(gwei("0.001").toString());
  });

  test.each([
    [MIN_TIP_SAMPLES - 1, "the node's suggestion"],
    [MIN_TIP_SAMPLES, "the median"],
  ])("with %i blocks holding transactions, the tip is %s", async (samples, expected) => {
    const provider = chain();
    provider.tips = [...Array(FEE_HISTORY_BLOCK_COUNT - samples).fill(BigNumber.from(0)), ...Array(samples).fill(gwei("3"))];
    provider.suggestedTip = gwei("0.5");
    const tip = expected === "the median" ? gwei("3") : gwei("0.5");
    expect((await estimate())[2].toString()).toBe(tip.toString());
  });

  test("on a quiet chain, the only transaction of the window does not set the tip", async () => {
    // Alpen testnet when its client paid a 2.25 gwei tip: a 0.0025 gwei base fee, no suggested tip,
    // and that transaction the only one of the window.
    const provider = chain();
    provider.baseFees = Array(FEE_HISTORY_BLOCK_COUNT + 1).fill(gwei("0.0025"));
    provider.tips = [...Array(FEE_HISTORY_BLOCK_COUNT - 1).fill(BigNumber.from(0)), gwei("2.25")];
    provider.suggestedTip = BigNumber.from(0);
    expectFees(await estimate(), gwei("0.0025"), gwei("0.005").add(MIN_PRIORITY_FEE_PER_GAS), MIN_PRIORITY_FEE_PER_GAS);
    // as the chain executor asks: 0.00015 gwei of tip, not 2.25
    expectFees(await estimate(CHAIN_ID, 1.5), gwei("0.00375"), gwei("0.00765"), gwei("0.00015"));
  });

  test("the tip is never below the floor", async () => {
    const provider = chain();
    provider.tips = Array(FEE_HISTORY_BLOCK_COUNT).fill(BigNumber.from(1));
    provider.suggestedTip = BigNumber.from(0);
    expect((await estimate())[2].toString()).toBe(MIN_PRIORITY_FEE_PER_GAS.toString());
  });

  test("without eth_maxPriorityFeePerGas there is no suggested tip", async () => {
    const provider = chain();
    provider.suggestedTip = new Error("the method eth_maxPriorityFeePerGas does not exist");
    expect((await estimate())[2].toString()).toBe(gwei("2").toString());
    expect(mockLogLines.map((line) => [line.level, line.bindings.component, line.message]))
      .toEqual([["debug", "gas-price", "eth_maxPriorityFeePerGas unavailable, using no suggested tip"]]);
  });

  test("scales the three fees", async () => {
    const provider = chain();
    provider.tips = Array(FEE_HISTORY_BLOCK_COUNT).fill(gwei("2"));
    expectFees(await estimate(CHAIN_ID, 1.5), gwei("30"), gwei("63"), gwei("3"));
  });
});

describe("without fee history", () => {
  test.each([
    ["fails", (provider: FakeProvider) => { provider.feeHistoryError = new Error("the method eth_feeHistory does not exist"); }],
    ["answers no base fee", (provider: FakeProvider) => { provider.feeHistoryAnswer = {oldestBlock: "0x1", baseFeePerGas: [], reward: []}; }],
    ["answers null", (provider: FakeProvider) => { provider.feeHistoryAnswer = null; }],
  ])("when eth_feeHistory %s, the latest block's base fee and the node's suggested tip", async (_case, breakHistory) => {
    const provider = chain();
    breakHistory(provider);
    provider.latestBaseFee = gwei("3");
    provider.suggestedTip = gwei("0.5");
    expectFees(await estimate(), gwei("3"), gwei("6.5"), gwei("0.5"));
    expect(provider.calls).toContain("getBlock:latest");
    const warnings = mockLogLines.filter((line) => line.level === "warn");
    expect(warnings.map((line) => [line.message, line.fields.chainId])).toEqual([["fee history estimate failed, using the latest block", CHAIN_ID]]);
  });

  test("a chain without EIP-1559 is refused", async () => {
    const provider = chain();
    provider.feeHistoryError = new Error("the method eth_feeHistory does not exist");
    provider.latestBaseFee = undefined;
    await expect(estimate()).rejects.toThrow("The latest block has no base fee: the network does not support EIP-1559");
  });
});

describe("sources", () => {
  test.each([1, 10, 56, 100, 8453, 42161, 11155111, 11155420, 84532, 421614])(
    "chain %i is priced from its own fee history, with no third-party gas API",
    async (chainId) => {
      const provider = chain(chainId);
      await estimate(chainId);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(provider.calls).toContain("eth_feeHistory");
    },
  );

  test.each([
    [137, "https://gasstation.polygon.technology/v2"],
    [80002, "https://gasstation.polygon.technology/amoy"],
  ])("chain %i is priced from the Polygon gas station (%s)", async (chainId, uri) => {
    const provider = chain(chainId);
    fetchSpy.mockResolvedValue({
      json: async () => ({estimatedBaseFee: 40.5, fast: {maxFee: 110.1234567891, maxPriorityFee: 30}}),
    } as unknown as Response);
    expectFees(await estimate(chainId), gwei("40.5"), gwei("110.123456789"), gwei("30"));
    expect(fetchSpy).toHaveBeenCalledWith(uri);
    expect(provider.calls).toEqual([]);
  });

  test("an unknown chain is refused", async () => {
    await expect(estimate(999)).rejects.toThrow("No network with chain id 999");
  });
});

describe("the transaction the chain executor sends", () => {
  test("on Gnosis it carries the estimated fees, not fixed ones", async () => {
    const provider = chain(100);
    provider.baseFees = Array(FEE_HISTORY_BLOCK_COUNT + 1).fill(gwei("0.006"));
    provider.tips = Array(FEE_HISTORY_BLOCK_COUNT).fill(gwei("0.05"));
    provider.suggestedTip = gwei("0.01");
    const tx = await populateTxGasPricesAndLimits(Network.instances.get("100")!, ethers.constants.AddressZero, ethers.constants.AddressZero, 0n, "0x");
    // (2 x 0.006 + 0.05) x 1.5 and 0.05 x 1.5, where Gnosis used to get a fixed 3 gwei and 2 gwei
    expect(tx.maxFeePerGas).toBe(hex(gwei("0.093")));
    expect(tx.maxPriorityFeePerGas).toBe(hex(gwei("0.075")));
  });
});
