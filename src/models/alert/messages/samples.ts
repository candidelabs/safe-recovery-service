import {SummaryMessageData} from "../../../utils/interfaces";
import {MessageData, MessageTemplateId, NetworkInfo} from "./types";

// Sample data for every message, used by `bun run messages:preview` and the message tests.

export const SAMPLE_NETWORKS: Record<number, NetworkInfo> = {
  1: {name: "Ethereum", blockExplorerUrl: "https://etherscan.io"},
  11155111: {name: "Sepolia", blockExplorerUrl: "https://sepolia.etherscan.io"},
  8453: {name: "Base", blockExplorerUrl: "https://basescan.org"},
};

export const SAMPLE_NOW = new Date("2026-11-10T14:05:00.000Z");
const ACCOUNT = "0x5b8f3c2a9d4e1f60718293a4b5c6d7e8f9a0b1c2";
const NEW_OWNER = "0x2f9e4d1c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e";
const OLD_GUARDIAN = "0xa1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const GUARDIAN = "0x7c3e9a1f5b2d8c4e6a0f3b7d9e1c5a2f8b4d6e0c";
const NEW_GUARDIAN = "0xd4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5";
const MODULE = "0xeac444e2f28469e641215f129874aff8294cafe0";
const TX = "0x9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0";

export const SAMPLE_OTP = "481920";

const header = (chainId: number, network: string) =>
  `Security: Changes have been made to your social recovery settings for account ${ACCOUNT} on ${network} (chainId: ${chainId}), Social Recovery Module v0.2.0 (recovery period: 7 days)`;

const summary = (
  chainId: number,
  networkName: string,
  recovery: NonNullable<SummaryMessageData["details"]>["recovery"],
  guardians: NonNullable<SummaryMessageData["details"]>["guardians"],
): SummaryMessageData => ({
  // the plain-text fields are not what the templates read; a short stand-in is enough here
  header: header(chainId, networkName),
  critical: recovery ? `RECOVERY ${recovery.status.toUpperCase()}` : undefined,
  accountChanges: [`Current Guardians:\n${guardians.current.join("\n")}`],
  details: {
    account: ACCOUNT,
    chainId,
    networkName,
    module: {address: MODULE, version: "0.2.0", recoveryPeriod: "7 days"},
    recovery,
    guardians,
  },
});

const executed = summary(11155111, "Sepolia", {
  status: "executed",
  newOwners: [NEW_OWNER],
  newThreshold: "1",
  nonce: "0",
  executeAfter: "2026-11-17T14:05:00.000Z",
  guardianApprovals: "1",
  blockNumber: 7215338,
  transactionHash: TX,
}, {added: [], removed: [], current: [GUARDIAN]});

const finalized = summary(11155111, "Sepolia", {
  status: "finalized",
  newOwners: [NEW_OWNER],
  newThreshold: "1",
  nonce: "0",
  blockNumber: 7266012,
  transactionHash: TX,
}, {added: [], removed: [], current: [GUARDIAN]});

const canceled = summary(11155111, "Sepolia", {
  status: "canceled",
  nonce: "0",
  blockNumber: 7219470,
  transactionHash: TX,
}, {added: [], removed: [], current: [GUARDIAN]});

const guardiansChanged = summary(8453, "Base", undefined, {
  added: [NEW_GUARDIAN],
  removed: [OLD_GUARDIAN],
  threshold: "2",
  current: [GUARDIAN, NEW_GUARDIAN],
});

// a row written before details existed: only the plain-text summary
const legacy: SummaryMessageData = {
  header: header(1, "Ethereum"),
  critical: `RECOVERY EXECUTED
New Threshold: 1
Nonce: 0
Execute After: 2026-11-17T14:05:00.000Z
Guardian Approvals: 1
Block: 21004512, Tx Hash: ${TX}`,
  accountChanges: [`Current Guardians:\n${GUARDIAN}`],
};

export interface MessageSample<T extends MessageTemplateId = MessageTemplateId> {
  name: string;
  templateId: T;
  data: MessageData[T];
}

const sample = <T extends MessageTemplateId>(name: string, templateId: T, data: MessageData[T]): MessageSample =>
  ({name, templateId, data}) as MessageSample;

export const MESSAGE_SAMPLES: MessageSample[] = [
  sample("auth-registration-otp", "authRegistrationOtp", {
    otp: SAMPLE_OTP, account: ACCOUNT, chainId: 11155111, expiresInMinutes: 10,
  }),
  sample("signature-request-otp", "signatureRequestOtp", {
    otp: SAMPLE_OTP, account: ACCOUNT, chainId: 11155111, expiresInMinutes: 10, newOwners: [NEW_OWNER], newThreshold: 1,
  }),
  sample("alert-subscription-otp", "alertSubscriptionOtp", {
    otp: SAMPLE_OTP, account: ACCOUNT, expiresInMinutes: 10,
  }),
  sample("target-verification-otp", "targetVerificationOtp", {
    otp: SAMPLE_OTP, expiresInMinutes: 10,
  }),
  sample("notification-recovery-started", "notification", {summaries: [executed]}),
  sample("notification-recovery-completed", "notification", {summaries: [finalized]}),
  sample("notification-recovery-canceled", "notification", {summaries: [canceled]}),
  sample("notification-guardians-changed", "notification", {summaries: [guardiansChanged]}),
  sample("notification-batch", "notification", {summaries: [guardiansChanged, executed]}),
  sample("notification-legacy-row", "notification", {summaries: [legacy]}),
];
