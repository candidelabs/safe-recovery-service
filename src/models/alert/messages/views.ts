import {ethers} from "ethers";
import {NotificationDetails, SummaryMessageData} from "../../../utils/interfaces";
import {BrandConfig, MessageTheme} from "./config";
import {
  MessageData,
  MessageTemplateId,
  NetworkResolver,
  NotificationMessageData,
  OtpMessageData,
  SignatureRequestOtpMessageData,
  TargetVerificationOtpMessageData,
} from "./types";

// The values a template sees. Every key a template may test is always present (undefined when it
// does not apply): Mustache looks a missing key up in the enclosing contexts, so an absent key could
// pick up a value of the same name from an outer object.
export type MessageChannel = "email" | "sms";

export interface ViewContext {
  brand: BrandConfig;
  theme: MessageTheme;
  resolveNetwork: NetworkResolver;
  channel: MessageChannel;
  now: Date;
}

export const buildView = <T extends MessageTemplateId>(
  templateId: T,
  data: MessageData[T],
  context: ViewContext,
): Record<string, unknown> => {
  const base = {brand: context.brand, theme: context.theme, year: context.now.getUTCFullYear()};
  switch (templateId) {
    case "notification":
      return {...base, ...notificationView(data as NotificationMessageData, context)};
    case "signatureRequestOtp":
      return {...base, ...signatureRequestOtpView(data as SignatureRequestOtpMessageData, context)};
    case "targetVerificationOtp":
      return {...base, ...targetVerificationOtpView(data as TargetVerificationOtpMessageData)};
    default:
      return {...base, ...otpView(data as OtpMessageData, context)};
  }
};

interface AddressView {
  address: string;
  short: string;
  url: string | undefined;
}

const otpView = (data: OtpMessageData, context: ViewContext) => {
  const network = data.chainId === undefined ? undefined : networkView(data.chainId, context);
  return {
    otp: data.otp,
    expiresInMinutes: data.expiresInMinutes,
    account: addressView(data.account, context, network?.explorer),
    network,
  };
};

const signatureRequestOtpView = (data: SignatureRequestOtpMessageData, context: ViewContext) => {
  const view = otpView(data, context);
  const newOwners = data.newOwners.map((owner) => addressView(owner, context, view.network?.explorer));
  return {
    ...view,
    newOwners,
    newOwnerCount: newOwners.length,
    newThreshold: data.newThreshold,
  };
};

// No account and no chain: the code verifies the address itself.
const targetVerificationOtpView = (data: TargetVerificationOtpMessageData) => ({
  otp: data.otp,
  expiresInMinutes: data.expiresInMinutes,
  account: undefined,
  network: undefined,
});

type RecoveryStatus = NonNullable<NotificationDetails["recovery"]>["status"];
// the most serious event of a batch picks the subject and the opening lines
const STATUS_PRIORITY: (RecoveryStatus | undefined)[] = ["executed", "finalized", "canceled", undefined];

const notificationView = (data: NotificationMessageData, context: ViewContext) => {
  const summaries = data.summaries.map((summary) => summaryView(summary, context));
  const statuses = data.summaries.map(recoveryStatus);
  const headlineStatus = STATUS_PRIORITY.find((status) => statuses.includes(status));
  const primary = summaries[Math.max(0, statuses.indexOf(headlineStatus))];
  return {
    summaries,
    count: summaries.length,
    isBatch: summaries.length > 1,
    headline: {
      recoveryExecuted: headlineStatus === "executed",
      recoveryFinalized: headlineStatus === "finalized",
      recoveryCanceled: headlineStatus === "canceled",
      settingsChanged: headlineStatus === undefined,
    },
    primary,
  };
};

const summaryView = (summary: SummaryMessageData, context: ViewContext) => {
  const details = summary.details;
  if (!details) return legacySummaryView(summary, context);
  const network = networkView(details.chainId, context, details.networkName);
  const address = (value: string) => addressView(value, context, network.explorer);
  const {recovery, guardians} = details;
  const added = new Set(guardians.added.map((guardian) => guardian.toLowerCase()));
  return {
    isLegacy: false,
    legacy: undefined,
    account: address(details.account),
    network,
    module: {
      ...address(details.module.address),
      version: details.module.version,
      recoveryPeriod: details.module.recoveryPeriod,
    },
    recovery: recovery === undefined ? undefined : {
      executed: recovery.status === "executed",
      finalized: recovery.status === "finalized",
      canceled: recovery.status === "canceled",
      newOwners: (recovery.newOwners ?? []).map(address),
      hasNewOwners: (recovery.newOwners ?? []).length > 0,
      newThreshold: recovery.newThreshold,
      nonce: recovery.nonce,
      executeAfter: recovery.executeAfter === undefined ? undefined : formatDate(recovery.executeAfter),
      executeAfterIso: recovery.executeAfter,
      guardianApprovals: recovery.guardianApprovals,
      blockNumber: recovery.blockNumber,
      transaction: transactionView(recovery.transactionHash, context, network.explorer),
    },
    guardians: {
      hasChanges: guardians.added.length > 0 || guardians.removed.length > 0 || guardians.threshold !== undefined,
      added: guardians.added.map(address),
      removed: guardians.removed.map(address),
      hasAdded: guardians.added.length > 0,
      hasRemoved: guardians.removed.length > 0,
      addedCount: guardians.added.length,
      removedCount: guardians.removed.length,
      threshold: guardians.threshold,
      current: guardians.current.map((guardian) => ({...address(guardian), isNew: added.has(guardian.toLowerCase())})),
      currentCount: guardians.current.length,
      hasCurrent: guardians.current.length > 0,
    },
  };
};

// Rows written before details existed carry only the plain-text summary; the account and network
// are read back from its header when it has the usual shape.
const LEGACY_HEADER = /for account (0x[0-9a-fA-F]{40}) on (.+?) \(chainId: (\d+)\)/;

const legacySummaryView = (summary: SummaryMessageData, context: ViewContext) => {
  const match = LEGACY_HEADER.exec(summary.header);
  const network = match ? networkView(Number(match[3]), context, match[2]) : undefined;
  const lines = [
    ...(summary.critical ? summary.critical.split("\n") : []),
    ...(summary.accountChanges ?? []).flatMap((change) => change.split("\n")),
  ].map((line) => line.trim()).filter((line) => line !== "");
  return {
    isLegacy: true,
    legacy: {header: summary.header, lines},
    account: match ? addressView(match[1], context, network?.explorer) : undefined,
    network,
    module: undefined,
    recovery: undefined,
    guardians: undefined,
  };
};

const recoveryStatus = (summary: SummaryMessageData): RecoveryStatus | undefined => {
  if (summary.details) return summary.details.recovery?.status;
  const match = /^RECOVERY (EXECUTED|FINALIZED|CANCELED)/.exec(summary.critical?.trim() ?? "");
  return match ? match[1].toLowerCase() as RecoveryStatus : undefined;
};

const networkView = (chainId: number, context: ViewContext, fallbackName?: string) => {
  const info = context.resolveNetwork(chainId);
  return {
    name: info?.name ?? fallbackName ?? `Chain ${chainId}`,
    chainId,
    explorer: info?.blockExplorerUrl?.replace(/\/+$/, ""),
  };
};

const addressView = (address: string, context: ViewContext, explorer?: string): AddressView => {
  const display = checksum(address);
  return {
    address: display,
    short: shorten(display, context.channel),
    url: explorer ? `${explorer}/address/${display}` : undefined,
  };
};

const transactionView = (hash: string, context: ViewContext, explorer?: string) => ({
  hash,
  short: shorten(hash, context.channel),
  url: explorer ? `${explorer}/tx/${hash}` : undefined,
});

const checksum = (address: string): string => {
  try {
    return ethers.utils.getAddress(address);
  } catch {
    return address;
  }
};

// "0x1234…abcd"; SMS gets three dots, as one non-GSM character would make every segment UCS-2
const shorten = (value: string, channel: MessageChannel): string =>
  value.length <= 13 ? value : `${value.slice(0, 6)}${channel === "sms" ? "..." : "…"}${value.slice(-4)}`;

const DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

// "10 Nov 2026, 14:05 UTC"
export const formatDate = (iso: string): string => {
  const date = new Date(iso);
  return isNaN(date.getTime()) ? iso : `${DATE_FORMAT.format(date)} UTC`;
};
