export enum EventType {
  GuardianAdded,
  GuardianRevoked,
  ChangedThreshold,
  RecoveryExecuted,
  RecoveryFinalized,
  RecoveryCanceled,
}

// How long a one-time code sent to an email address or phone number stays valid.
export const OTP_VALIDITY_MINUTES = 10;

export const MessageStatements = {
  "auth-register": "I authorize Safe Recovery Service to sign a recovery request for my account after I authenticate using {{target}} (via {{channel}})",
  "auth-fetch": "I request to retrieve all authentication methods currently registered to my account with Safe Recovery Service",
  "auth-delete": "I request to remove the authentication method with registration ID {{id}} from my account on Safe Recovery Service",
  "auth-metadata": "I request to update the metadata stored for my account with Safe Recovery Service",
  //
  "alerts-subscribe": "I agree to receive Social Recovery Module alert notifications for {{account}} on all supported chains sent to {{target}} (via {{channel}})",
  "alerts-fetch": "I request to retrieve all Social Recovery Module alert subscriptions linked to my account",
  "alerts-unsubscribe": "I request to unsubscribe from all Social Recovery Module alert subscriptions linked to my account",
}