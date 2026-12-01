import {SummaryMessageData} from "../../../utils/interfaces";

// Every message the service sends. Each id has an email template directory and an SMS template
// (templates/email/<file>/, templates/sms/<file>.txt) named by TEMPLATE_FILES.
export const MESSAGE_TEMPLATE_IDS = [
  "authRegistrationOtp",
  "signatureRequestOtp",
  "alertSubscriptionOtp",
  "targetVerificationOtp",
  "notification",
] as const;
export type MessageTemplateId = typeof MESSAGE_TEMPLATE_IDS[number];

export const TEMPLATE_FILES: Record<MessageTemplateId, string> = {
  authRegistrationOtp: "auth-registration-otp",
  signatureRequestOtp: "signature-request-otp",
  alertSubscriptionOtp: "alert-subscription-otp",
  targetVerificationOtp: "target-verification-otp",
  notification: "notification",
};

// The one-time codes sent to verify a channel or approve a request.
export interface OtpMessageData {
  otp: string;
  account: string;
  // the chain the code is for; omitted when it covers the account on every chain (alert subscriptions)
  chainId?: number;
  expiresInMinutes: number;
}

export interface SignatureRequestOtpMessageData extends OtpMessageData {
  chainId: number;
  // the owners and threshold the account will have once the recovery the guardian signs goes through
  newOwners: string[];
  newThreshold: number;
}

// The code that verifies an email address or phone number (POST /v1/auth/verification/request). It belongs to the
// address, not to an account or a chain, so it names neither.
export interface TargetVerificationOtpMessageData {
  otp: string;
  expiresInMinutes: number;
}

export interface NotificationMessageData {
  // one per (account, chainId, module), batched per target
  summaries: SummaryMessageData[];
}

export interface MessageData {
  authRegistrationOtp: OtpMessageData;
  signatureRequestOtp: SignatureRequestOtpMessageData;
  alertSubscriptionOtp: OtpMessageData;
  targetVerificationOtp: TargetVerificationOtpMessageData;
  notification: NotificationMessageData;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

// What the renderer knows about a chain: its display name and, when configured, a block explorer.
export interface NetworkInfo {
  name: string;
  blockExplorerUrl?: string;
}
export type NetworkResolver = (chainId: number) => NetworkInfo | undefined;
