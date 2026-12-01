import {MessageData, MessageTemplateId} from "./messages/types";
import type {Logger} from "../../logging";
import logger from "../../utils/logger";

export abstract class AlertChannel {
  public alertId: string;
  public channelName: string;
  // Bound to this channel: every line carries component, channel and alertId.
  protected readonly log: Logger;

  protected constructor(alertId: string, channelName: string) {
    this.alertId = alertId;
    this.channelName = channelName;
    this.log = logger.child({ component: "alerts", channel: channelName, alertId });
  }

  /**
   * Verifies and sanitizes a channel target.
   */
  abstract sanitizeTarget(target: string): Promise<string | undefined>;

  /**
   * Masks a channel target.
   */
  abstract maskTarget(target: string): Promise<string>;

  /**
   * Generates a challenge that can be later verified (outputs the raw challenge and a hashed version).
   */
  abstract generateChallenge(seed: string): Promise<[string, string]>;

  /**
   * Verifies a challenge to be correct when provided with the correct seed.
   */
  abstract verifyChallenge(challenge: string, hashedChallenge: string, seed: string): Promise<boolean>;

  /**
   * Renders a message template (see MessageRenderer) and sends it to the target.
   * @param templateId The message to send.
   * @param target The target email address or phone number.
   * @param data The values the template shows.
   * @returns Whether the message was accepted for delivery (failures are logged, never thrown).
   */
  abstract sendMessage<T extends MessageTemplateId>(templateId: T, target: string, data: MessageData[T]): Promise<boolean>;

  /**
   * Performs a health check to determine if the alert channel is available.
   */
  abstract healthCheck(): Promise<boolean>;
}
