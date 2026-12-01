// Stored as JSON on each AlertSubscriptionNotification row (data.message). header / critical /
// accountChanges are the plain-text summary every version has written; details carries the same
// facts as structured data for the message templates, and is absent on rows written before it.
export interface SummaryMessageData {
  header: string;
  critical?: string;
  accountChanges?: string[];
  details?: NotificationDetails;
}

// JSON only: big integers are decimal strings, dates ISO 8601 strings. A type, not an interface, so it
// fits Prisma's JSON input type.
export type NotificationDetails = {
  account: string;
  chainId: number;
  networkName: string;
  module: {
    address: string;
    version: string;
    recoveryPeriod: string; // "7 days"
  };
  // the latest recovery event of the batch, if any
  recovery?: {
    status: "executed" | "finalized" | "canceled";
    newOwners?: string[]; // v0.2.0 logs carry the proposed owners; v0.1.0 logs only their hash
    newThreshold?: string;
    nonce: string;
    executeAfter?: string; // executed only: when the recovery can be finalized
    guardianApprovals?: string;
    blockNumber: number;
    transactionHash: string;
  };
  guardians: {
    added: string[];
    removed: string[];
    threshold?: string; // the new guardian threshold, when it changed
    current: string[];
  };
};

export interface SmtpConfig {
  from: string;
  //
  host: string;
  port: number;
  secure: boolean;
  auth: {
    type: 'oauth2' | 'login';
    user: string;
    pass?: string;
    accessToken?: string
  }
}

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export interface WebhookConfig {
  endpoint: string;
  authorizationHeader?: string;
}

