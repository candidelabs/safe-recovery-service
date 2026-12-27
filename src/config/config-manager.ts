import Joi from "joi";
import {ethereumAddress, ethereumPrivateKey} from "../validations/custom.validation";
import {PrivateKeySigner} from "../models/signer/private-key-signer";
import {Signers} from "../models/signer/signers";
import {Alerts} from "../models/alert/alerts";
import {EmailAlertChannel} from "../models/alert/email-alert-channel";
import {SMSAlertChannel} from "../models/alert/sms-alert-channel";
import {Network} from "../models/network";
import {ethers} from "ethers";
import {KMSSigner} from "../models/signer/kms-signer";
import {e164Regex, periodToSeconds, toNormalCase} from "../utils";
import {SmtpConfig, TwilioConfig, WebhookConfig} from "../utils/interfaces";
import isURL from "validator/lib/isURL";
import {registerSecret} from "../logging";
import logger from "../utils/logger";
import {findRecoveryModuleVariant} from "../utils/recovery-modules";
import {RecoveryModuleConfig} from "../models/recovery-module";
import {MULTICALL3_ADDRESS} from "../utils/erc6492";
import {MessagesConfig, parseMessagesConfig, RawMessagesConfig} from "../models/alert/messages/config";
import {MessageRenderer} from "../models/alert/messages/renderer";

const log = logger.child({ component: "config" });

type Config = {
  options: {
    env: string;
    port: number | string;
    indexerAlert: string;
    skipFirstAccountSetupAlert?: boolean;
    suppressAlerts?: boolean | string;
    sentryDSN?: string;
    // how many reverse proxies are in front of the service (see parseTrustProxy)
    trustProxy?: boolean | number | string | null;
    rateLimit: number | string;
    // requests per client and minute on the endpoints that send or check a code (see parseOtpRateLimit)
    otpRateLimit?: number | string | null;
    supportEmail?: string;
    // ISO dates announced with the Deprecation / Sunset headers on requests that name no recovery module
    moduleFallbackDeprecation?: string;
    moduleFallbackSunset?: string;
    // who may call the service at all: an API key in the path or a bearer token (see parseAuthentication)
    authentication?: {apiKey?: string; bearerToken?: string} | string;
    // whether ERC-6492 signatures are accepted, and which init data of undeployed accounts is kept (see parseCounterfactualAccounts)
    counterfactualAccounts?: {erc6492?: boolean | string; storeInitData?: string} | string | null;
  };
  signers: Array<{
    id: string;
    privateKey?: string;
    awsKMS?: {
      accessKeyId: string;
      secretAccessKeyId: string;
      region: string;
      kmsKeyId: string;
    };
  }>;
  alerts: Array<{
    id: string;
    channels: {
      email?: {
        smtp?: SmtpConfig;
        webhook?: WebhookConfig;
      };
      sms?: {
        twilio?: TwilioConfig
        webhook?: WebhookConfig;
      };
    };
  }>;
  networks: {
    [network: string]: {
      enabled: boolean;
      chainId: string | number;
      jsonRpcEndpoint: string;
      recoveryModules?: Array<{
        address: string;
        fallback?: boolean | string;
        indexer: IndexerConfig;
      }>;
      // Legacy shape: a single module, the fallback, indexed with the network's 'indexer' block.
      recoveryModuleAddress?: string;
      executeRecoveryRequests?: {
        enabled: boolean;
        signer?: string;
        rateLimit?: {maxPerAccount: string | number, period: string} | '~';
      } | '~';
      finalizeRecoveryRequests?: {
        enabled: boolean;
        signer?: string;
        rateLimit?: {maxPerAccount: string | number, period: string} | '~';
      } | string;
      guardian?: string | '~';
      alerts?: string | '~';
      indexer?: IndexerConfig;
      // Multicall3 used to verify ERC-6492 signatures of undeployed accounts; defaults to the canonical address
      multicall3?: string;
      // the sponsored deployment of undeployed accounts from their stored init data (see parseDeployAccounts)
      deployAccounts?: unknown;
      // links addresses and transactions in messages, e.g. "https://sepolia.etherscan.io"
      blockExplorerUrl?: string;
    };
  };
  // the brand and templates of the emails and SMS the service sends (see parseMessagesConfig)
  messages?: RawMessagesConfig;
};

type IndexerConfig = {
  enabled: boolean | string,
  startBlock: number | string
};

export class Configuration {
  public environment!: string;
  public indexerPaused!: boolean;
  public port!: number;
  public sentryDSN?: string;
  public indexerAlert!: string;
  // the number of reverse proxies trusted in front of the service (0: none), Express's 'trust proxy' hop count
  public trustProxy!: number;
  public rateLimit!: number;
  // requests per client and minute on the endpoints that send or check a code; undefined: no limit of their own
  public otpRateLimit?: number;
  public skipFirstAccountSetupAlert!: boolean;
  public suppressAlerts!: boolean;
  public supportEmail?: string;
  public messages!: MessagesConfig;
  public moduleFallbackDeprecation?: Date;
  public moduleFallbackSunset?: Date;
  public authentication!: ServiceAuthentication;
  public counterfactualAccounts!: CounterfactualAccounts;
  private readonly config: Config;
  private static _instance?: Configuration;

  private constructor(config: Config) {
    this.config = this.resolveEnvVariables(config);
    this.registerSecrets(this.config);
  }

  // Config values that must never appear in a log line. Once registered, any
  // occurrence of a value anywhere in a line is replaced by [REDACTED:<label>]; identifiers (signer
  // and alert ids, SMTP hosts and users, Twilio SIDs, chain ids) stay loggable.
  private registerSecrets(config: Config) {
    registerSecret(config.options?.sentryDSN, "options.sentryDSN");
    const authentication = config.options?.authentication;
    if (typeof authentication === "object" && authentication !== null) {
      registerSecret(authentication.apiKey, "options.authentication.apiKey");
      registerSecret(authentication.bearerToken, "options.authentication.bearerToken");
    }
    for (const signer of Array.isArray(config.signers) ? config.signers : []) {
      registerSecret(signer?.privateKey, `signers.${signer?.id}.privateKey`);
      registerSecret(signer?.awsKMS?.accessKeyId, `signers.${signer?.id}.awsKMS.accessKeyId`);
      registerSecret(signer?.awsKMS?.secretAccessKeyId, `signers.${signer?.id}.awsKMS.secretAccessKeyId`);
    }
    for (const alert of Array.isArray(config.alerts) ? config.alerts : []) {
      const email = alert?.channels?.email;
      const sms = alert?.channels?.sms;
      registerSecret(email?.smtp?.auth?.pass, `alerts.${alert?.id}.email.smtp.pass`);
      registerSecret(email?.smtp?.auth?.accessToken, `alerts.${alert?.id}.email.smtp.accessToken`);
      registerSecret(email?.webhook?.endpoint, `alerts.${alert?.id}.email.webhook.endpoint`);
      registerSecret(email?.webhook?.authorizationHeader, `alerts.${alert?.id}.email.webhook.authorizationHeader`);
      registerSecret(sms?.twilio?.authToken, `alerts.${alert?.id}.sms.twilio.authToken`);
      registerSecret(sms?.webhook?.endpoint, `alerts.${alert?.id}.sms.webhook.endpoint`);
      registerSecret(sms?.webhook?.authorizationHeader, `alerts.${alert?.id}.sms.webhook.authorizationHeader`);
    }
    for (const [name, network] of Object.entries(config.networks ?? {})) {
      registerSecret(network?.jsonRpcEndpoint, `networks.${name}.jsonRpcEndpoint`);
    }
  }

  public static instance(config?: Config): Configuration {
    if (!Configuration._instance) {
      if (!config) {
        throw new Error("Configuration not initialized. Provide config on first use.");
      }
      Configuration._instance = new Configuration(config);
      Configuration._instance.initializeConfig();
    }
    return Configuration._instance;
  }

  private resolveEnvVariables(config: Config): Config {
    const ENV_INTERP_REGEX = /\$\{ENV::([A-Za-z_][A-Za-z0-9_]*)\}/g;
    const resolveValue = (value: unknown): unknown => {
      if (typeof value !== "string") return value;
      return value.replace(ENV_INTERP_REGEX, (_, envVar: string) => {
        const resolved = process.env[envVar];
        if (!resolved) {
          // the name is logged as `missingEnv`; the value, by construction, never exists
          throw Object.assign(new Error(`Environment variable '${envVar}' is not set.`), { missingEnv: [envVar] });
        }
        return resolved;
      });
    };

    const deepResolve = (obj: any): any => {
      if (typeof obj === "object" && obj !== null) {
        for (const key in obj) {
          obj[key] = deepResolve(obj[key]);
        }
      } else {
        return resolveValue(obj);
      }
      return obj;
    };

    return deepResolve({ ...config });
  }

  private initializeConfig() {
    this.initializeOptions(this.config.options);
    this.initializeMessages(this.config.messages);
    this.initializeSigners(this.config.signers);
    this.initializeAlerts(this.config.alerts);
    this.initializeNetworks(this.config.networks);
  }

  private initializeOptions(options: Config["options"]) {
    if (!options.env || !options.port || !options.indexerAlert) {
      throw new Error("Options configuration is invalid. 'env', 'port' and 'indexerAlert' are required.");
    }
    options.env = options.env.toLowerCase();
    if (options.env !== "development" && options.env !== "development:indexer" && options.env !== "production") {
      throw new Error("Options.env must be either 'development', 'development:indexer' or 'production'");
    }
    const port = Number(options.port);
    if (isNaN(port) || port <= 0) {
      throw new Error("Options.port must be a valid positive number.");
    }
    
    const rateLimit = Number(options.rateLimit);
    if (isNaN(rateLimit) || rateLimit <= 0) {
      throw new Error("Options.rateLimit must be a valid positive number.");
    }

    if (options.sentryDSN){
      this.sentryDSN = options.sentryDSN;
    }
    // 'development:indexer' behaves as 'development' everywhere, except that it keeps the indexer running
    this.environment = options.env === "production" ? "production" : "development";
    this.indexerPaused = options.env !== "production" && options.env !== "development:indexer";
    if (this.indexerPaused) {
      log.warn(
        { optionsEnv: options.env, hint: "set options.env to 'production' or 'development:indexer' to run it" },
        "indexer paused on all networks"
      );
    }
    this.port = port;
    this.indexerAlert = options.indexerAlert;
    this.skipFirstAccountSetupAlert = options.skipFirstAccountSetupAlert ?? false;
    this.suppressAlerts = (options.suppressAlerts ?? false).toString().toLowerCase() === "true";
    if (this.suppressAlerts) {
      log.warn({ hint: "options.suppressAlerts=true; OTPs are unaffected" }, "event notification alerts suppressed");
    }
    this.trustProxy = parseTrustProxy(options.trustProxy);
    if (options.trustProxy === undefined || options.trustProxy === null || options.trustProxy === "~") {
      log.warn(
        { hint: "behind a reverse proxy, set options.trustProxy to the number of proxies, else every client shares the proxy's rate limit; set it to false to say there is none" },
        "options.trustProxy not set, no proxy is trusted"
      );
    }
    this.rateLimit = rateLimit;
    this.otpRateLimit = parseOtpRateLimit(options.otpRateLimit);

    if (options.supportEmail !== undefined) {
      if (typeof options.supportEmail !== "string" || options.supportEmail.trim() === "") {
        throw new Error("Options.supportEmail must be a non-empty string when provided.");
      }
      this.supportEmail = options.supportEmail.trim();
    }

    const {deprecation, sunset} = parseModuleFallbackDates(options);
    this.moduleFallbackDeprecation = deprecation;
    this.moduleFallbackSunset = sunset;

    this.authentication = parseAuthentication(options.authentication);

    this.counterfactualAccounts = parseCounterfactualAccounts(options.counterfactualAccounts);
    const {erc6492, storeInitData} = this.counterfactualAccounts;
    log.info({ erc6492, storeInitData }, "counterfactual accounts configured");
  }

  // Reads every template once, so a broken custom template fails the boot rather than a send.
  private initializeMessages(messages: Config["messages"]) {
    this.messages = parseMessagesConfig(messages, this.supportEmail);
    MessageRenderer.configure(this.messages, (chainId) => {
      const network = Network.instances.get(chainId.toString());
      return network ? {name: toNormalCase(network.name), blockExplorerUrl: network.blockExplorerUrl} : undefined;
    });
  }

  private initializeSigners(signers: Config["signers"]) {
    if (!signers || signers.length === 0) {
      throw new Error("At least one signer must be provided.");
    }

    signers.forEach((signer, index) => {
      if (!signer.id) {
        throw new Error(`Signer at index ${index} must have an 'id'.`);
      }
      if (!signer.privateKey && !signer.awsKMS) {
        throw new Error(`Signer '${signer.id}' must have either 'privateKey' or 'awsKMS' defined.`);
      }

      if (signer.privateKey && signer.awsKMS) {
        throw new Error(`Signer '${signer.id}' cannot have both 'privateKey' and 'awsKMS' defined.`);
      }

      if (signer.privateKey){
        const privateKeyValidation = Joi.required().custom(ethereumPrivateKey).validate(signer.privateKey);
        if (privateKeyValidation.error){
          throw new Error(`Signer '${signer.id}' has an invalid 'privateKey': ${privateKeyValidation.error.message}`);
        }
        const signerObject = new PrivateKeySigner(signer.id, signer.privateKey);
        Signers.instance().addSigner(signerObject);
      }

      if (signer.awsKMS){
        if (!signer.awsKMS.accessKeyId || !signer.awsKMS.secretAccessKeyId || !signer.awsKMS.region || !signer.awsKMS.kmsKeyId) {
          throw new Error(`Signer '${signer.id}' must have all fields 'accessKeyId', 'secretAccessKeyId', 'region', and 'kmsKeyId' defined.`);
        }
        const signerObject = new KMSSigner(
          signer.id,
          signer.awsKMS.accessKeyId,
          signer.awsKMS.secretAccessKeyId,
          signer.awsKMS.region,
          signer.awsKMS.kmsKeyId
        );
        Signers.instance().addSigner(signerObject);
      }

    });
  }

  private initializeAlerts(alerts: Config["alerts"]) {
    alerts.forEach((alert, index) => {
      if (!alert.id) {
        throw new Error(`Alert at index ${index} must have an 'id'.`);
      }
      const channels = alert.channels;
      if (!channels.email && !channels.sms) {
        throw new Error(`Alert '${alert.id}' must have at least one channel defined (email or sms).`);
      }

      if (channels.email) {
        if (!channels.email.smtp && !channels.email.webhook) {
          throw new Error(
            `Email channel for alert '${alert.id}' must have either 'smtp' or 'webhook'.`
          );
        }
        if (channels.email.smtp && channels.email.webhook) {
          throw new Error(
            `Email channel for alert '${alert.id}' cannot have both 'smtp' and 'webhook' defined.`
          );
        }
        let emailAlertChannel: EmailAlertChannel;
        if (channels.email.smtp){
          const smtpPort = Number(channels.email.smtp.port);
          if (isNaN(smtpPort) || smtpPort <= 0) {
            throw new Error(`Email channel for alert '${alert.id}' must have 'smtp.port' as a valid positive number.`);
          }
          if (
            !channels.email.smtp.from
            || !channels.email.smtp.host
            || !channels.email.smtp.auth
            || !channels.email.smtp.auth.type
            || !channels.email.smtp.auth.user
          ) {
            throw new Error(`Email channel for alert '${alert.id}' must have all fields 'smtp.from', 'smtp.host', 'smtp.auth', 'smtp.auth.type', and 'smtp.auth.user' defined.`);
          }
          if (channels.email.smtp.auth.type.toLowerCase() != 'oauth2' && channels.email.smtp.auth.type.toLowerCase() != 'login'){
            throw new Error(`Email channel for alert '${alert.id}' must have 'smtp.auth.type' as either 'oauth2' or 'login'`);
          }
          if (channels.email.smtp.auth.type.toLowerCase() == 'oauth2' && !channels.email.smtp.auth.accessToken){
            throw new Error(`Email channel for alert '${alert.id}' must have 'smtp.auth.accessToken' because type is defined as 'oauth2'`);
          }
          if (channels.email.smtp.auth.type.toLowerCase() == 'login' && !channels.email.smtp.auth.pass){
            throw new Error(`Email channel for alert '${alert.id}' must have 'smtp.auth.pass' because type is defined as 'login'`);
          }
          emailAlertChannel = new EmailAlertChannel(alert.id, channels.email.smtp, undefined);
        }
        if (channels.email.webhook){
          if (!channels.email.webhook.endpoint){
            throw new Error(`Email channel for alert '${alert.id}' webhook config must have 'webhook.endpoint' defined.`);
          }
          if (!isURL(channels.email.webhook.endpoint)){
            throw new Error(`Email channel for alert '${alert.id}' invalid url for 'webhook.endpoint' defined.`);
          }
          emailAlertChannel = new EmailAlertChannel(alert.id, undefined, channels.email.webhook);
        }
        Alerts.instance().addAlertChannel(alert.id, emailAlertChannel!);
      }

      if (channels.sms) {
        if (!channels.sms.twilio && !channels.sms.webhook) {
          throw new Error(
            `SMS channel for alert '${alert.id}' must have either 'twilio' or 'webhook'.`
          );
        }
        if (channels.sms.twilio && channels.sms.webhook) {
          throw new Error(
            `SMS channel for alert '${alert.id}' cannot have both 'twilio' and 'webhook'.`
          );
        }
        let smsAlertChannel: SMSAlertChannel;
        if (channels.sms.twilio){
          if (
            !channels.sms.twilio.accountSid
            || !channels.sms.twilio.authToken
            || !channels.sms.twilio.fromNumber
          ) {
            throw new Error(`SMS channel for alert '${alert.id}' twilio config must have all fields 'twilio.accountSid', 'twilio.authToken', and 'twilio.fromNumber' defined.`);
          }
          if (!e164Regex.test(channels.sms.twilio.fromNumber)){
            throw new Error(`SMS channel for alert '${alert.id}' twilio config must have a valid 'twilio.fromNumber' value that follows E.164 format (https://www.twilio.com/docs/glossary/what-e164).`);
          }
          smsAlertChannel = new SMSAlertChannel(alert.id, channels.sms.twilio, undefined);
        }
        if (channels.sms.webhook){
          if (!channels.sms.webhook.endpoint){
            throw new Error(`SMS channel for alert '${alert.id}' webhook config must have 'webhook.endpoint' defined.`);
          }
          if (!isURL(channels.sms.webhook.endpoint)){
            throw new Error(`SMS channel for alert '${alert.id}' invalid url for 'webhook.endpoint' defined.`);
          }
          smsAlertChannel = new SMSAlertChannel(alert.id, undefined, channels.sms.webhook);
        }
        Alerts.instance().addAlertChannel(alert.id, smsAlertChannel!);
      }
    });
    if (!Alerts.instance().alertIdExists(this.indexerAlert)){
      throw new Error(`options.indexerAlert '${this.indexerAlert}' is not found in declared alerts.`);
    }
  }

  private initializeNetworks(networks: Config["networks"]) {
    if (!networks || Object.keys(networks).length === 0) {
      throw new Error("At least one network configuration must be provided.");
    }
    Object.entries(networks).forEach(([networkName, networkConfig]) => {
      if (!networkConfig.enabled) return; // Skip disabled networks
      const chainId = Number(networkConfig.chainId);
      if (isNaN(chainId)) {
        throw new Error(`Network '${networkName}' 'chainId' must be a valid number.`);
      }
      if (!networkConfig.jsonRpcEndpoint) {
        throw new Error(`Network '${networkName}' must have a 'jsonRpcEndpoint'.`);
      }
      const recoveryModules = parseRecoveryModules(networkName, networkConfig);
      //
      if (typeof networkConfig.executeRecoveryRequests == "string" && networkConfig.executeRecoveryRequests !== "~") throw new Error(`Network '${networkName}' cannot have 'executeRecoveryRequests' field as a string.`);
      if (!networkConfig.executeRecoveryRequests || typeof networkConfig.executeRecoveryRequests == "string"){
        networkConfig.executeRecoveryRequests = {enabled: false};
      }
      if (networkConfig.executeRecoveryRequests.enabled && !networkConfig.executeRecoveryRequests.signer) {
        throw new Error(
          `Network '${networkName}' executeRecoveryRequests requires a 'signer' when enabled.`
        );
      }
      if (networkConfig.executeRecoveryRequests.enabled) {
        if (!Signers.instance().getSigner(networkConfig.executeRecoveryRequests.signer!)){
          throw new Error(
            `Network '${networkName}' executeRecoveryRequests.signer is not found in declared signers.`
          );
        }
      }
      //
      let executionSponsorshipRateLimiting: {maxPerAccount: number, period: number} | undefined = undefined;
      if (typeof networkConfig.executeRecoveryRequests.rateLimit == "string" && networkConfig.executeRecoveryRequests.rateLimit !== "~") throw new Error(`Network '${networkName}' cannot have 'executeRecoveryRequests.rateLimit' field as a string.`);
      if (!networkConfig.executeRecoveryRequests.rateLimit || typeof networkConfig.executeRecoveryRequests.rateLimit == "string"){
        executionSponsorshipRateLimiting = undefined;
      }else{
        const maxPerAccount = Number(networkConfig.executeRecoveryRequests.rateLimit.maxPerAccount);
        if (isNaN(maxPerAccount) || maxPerAccount <= 0) {
          throw new Error("executeRecoveryRequests.rateLimit.maxPerAccount must be a valid positive number.");
        }
        executionSponsorshipRateLimiting = {
          maxPerAccount: Number(networkConfig.executeRecoveryRequests.rateLimit.maxPerAccount),
          period: periodToSeconds(networkConfig.executeRecoveryRequests.rateLimit.period),
        }
      }
      //
      if (typeof networkConfig.finalizeRecoveryRequests == "string" && networkConfig.finalizeRecoveryRequests !== "~") throw new Error(`Network '${networkName}' cannot have 'finalizeRecoveryRequests' field as a string.`);
      if (!networkConfig.finalizeRecoveryRequests || typeof networkConfig.finalizeRecoveryRequests == "string"){
        networkConfig.finalizeRecoveryRequests = {enabled: false};
      }
      if (networkConfig.finalizeRecoveryRequests.enabled && !networkConfig.finalizeRecoveryRequests.signer) {
        throw new Error(
          `Network '${networkName}' finalizeRecoveryRequests requires a 'signer' when enabled.`
        );
      }
      if (networkConfig.finalizeRecoveryRequests.enabled) {
        if (!Signers.instance().getSigner(networkConfig.finalizeRecoveryRequests.signer!)){
          throw new Error(
            `Network '${networkName}' finalizeRecoveryRequests.signer is not found in declared signers.`
          );
        }
      }
      let finalizationSponsorshipRateLimiting: {maxPerAccount: number, period: number} | undefined = undefined;
      if (typeof networkConfig.finalizeRecoveryRequests.rateLimit == "string" && networkConfig.finalizeRecoveryRequests.rateLimit !== "~") throw new Error(`Network '${networkName}' cannot have 'finalizeRecoveryRequests.rateLimit' field as a string.`);
      if (!networkConfig.finalizeRecoveryRequests.rateLimit || typeof networkConfig.finalizeRecoveryRequests.rateLimit == "string"){
        finalizationSponsorshipRateLimiting = undefined;
      }else{
        const maxPerAccount = Number(networkConfig.finalizeRecoveryRequests.rateLimit.maxPerAccount);
        if (isNaN(maxPerAccount) || maxPerAccount <= 0) {
          throw new Error("finalizeRecoveryRequests.rateLimit.maxPerAccount must be a valid positive number.");
        }
        finalizationSponsorshipRateLimiting = {
          maxPerAccount: Number(networkConfig.finalizeRecoveryRequests.rateLimit.maxPerAccount),
          period: periodToSeconds(networkConfig.finalizeRecoveryRequests.rateLimit.period),
        }
      }
      //
      if (networkConfig.guardian && networkConfig.guardian != "~") {
        if (!Signers.instance().getSigner(networkConfig.guardian)){
          throw new Error(
            `Specified guardian for network '${networkName}' is not found in declared signers.`
          );
        }
      }
      //
      if (networkConfig.alerts && networkConfig.alerts != "~") {
        if (!Alerts.instance().alertIdExists(networkConfig.alerts)){
          throw new Error(
            `Alerts for network '${networkName}' is not found in declared alerts.`
          );
        }
      }
      //
      const multicall3 = networkConfig.multicall3 ?? MULTICALL3_ADDRESS;
      if (typeof multicall3 !== "string" || !ethers.utils.isAddress(multicall3)) {
        throw new Error(`Network '${networkName}' 'multicall3' must be a valid address.`);
      }
      //
      const deployAccounts = parseDeployAccounts(networkName, networkConfig.deployAccounts);
      if (deployAccounts.enabled) {
        this.checkDeployAccounts(networkName, chainId, deployAccounts, networkConfig.guardian == "~" ? undefined : networkConfig.guardian);
      }
      //
      const blockExplorerUrl = networkConfig.blockExplorerUrl === "~" ? undefined : networkConfig.blockExplorerUrl;
      if (blockExplorerUrl !== undefined && (typeof blockExplorerUrl !== "string" || !isURL(blockExplorerUrl, {protocols: ["https", "http"], require_protocol: true}))) {
        throw new Error(`Network '${networkName}' 'blockExplorerUrl' must be an absolute http(s) URL.`);
      }
      //
      new Network(
        networkName,
        chainId,
        recoveryModules,
        networkConfig.jsonRpcEndpoint,
        new ethers.providers.JsonRpcProvider(networkConfig.jsonRpcEndpoint),
        {...networkConfig.executeRecoveryRequests, rateLimit: executionSponsorshipRateLimiting},
        {...networkConfig.finalizeRecoveryRequests, rateLimit: finalizationSponsorshipRateLimiting},
        networkConfig.guardian == "~" ? undefined : networkConfig.guardian,
        networkConfig.alerts == "~" ? undefined : networkConfig.alerts,
        ethers.utils.getAddress(multicall3),
        deployAccounts,
        blockExplorerUrl?.replace(/\/+$/, ""),
      );
    });
    if (Network.instances.instances.length === 0) {
      throw new Error("At least one enabled network configuration must be provided.");
    }
  }

  // The checks of an enabled deployAccounts block that need the rest of the configuration, and its boot lines.
  private checkDeployAccounts(networkName: string, chainId: number, deployAccounts: EnabledDeployAccounts, guardian: string | undefined) {
    const {signer: signerId, factories, requireGuardian, maxGas, rateLimit} = deployAccounts;
    if (!Signers.instance().getSigner(signerId)) {
      throw new Error(`Network '${networkName}' deployAccounts.signer is not found in declared signers.`);
    }
    // only a registration stores init data, and a network without a guardian takes none
    if (!guardian) {
      throw new Error(`Network '${networkName}' deployAccounts requires a 'guardian': without one nothing registers, so no init data is stored.`);
    }
    const context = { network: networkName, chainId };
    if (signerId === guardian) {
      log.warn(
        { ...context, signerId, hint: "a dedicated signer keeps the guardian's key and its queue apart from paid deployments" },
        "account deployment signer is also the guardian"
      );
    }
    if (rateLimit === undefined) {
      log.warn({ ...context, hint: "set deployAccounts.rateLimit" }, "account deployment sponsorship has no rate limit");
    }
    if (this.counterfactualAccounts.storeInitData === "never") {
      log.warn(
        { ...context, hint: "only init data stored under an earlier options.counterfactualAccounts.storeInitData can be deployed" },
        "account deployment sponsorship enabled but no init data is stored"
      );
    }
    log.info(
      { ...context, signerId, factoryCount: factories.length, requireGuardian, maxGas, rateLimit },
      "account deployment sponsorship configured"
    );
  }
}

// The dates the module fallback (a request that names no recovery module) was deprecated and stops
// working; each is announced in its header once set (see utils/module-fallback.ts).
export const parseModuleFallbackDates = (options: Pick<Config["options"], "moduleFallbackDeprecation" | "moduleFallbackSunset">) => {
  const parse = (field: "moduleFallbackDeprecation" | "moduleFallbackSunset"): Date | undefined => {
    const value = options[field];
    if (value === undefined || value === "" || value === "~") return undefined;
    const date = typeof value === "string" && Joi.date().iso().validate(value).error === undefined ? new Date(value) : undefined;
    if (!date) {
      throw new Error(`Options.${field} must be an ISO 8601 date, e.g. 2027-02-01.`);
    }
    return date;
  };
  const deprecation = parse("moduleFallbackDeprecation");
  const sunset = parse("moduleFallbackSunset");
  if (deprecation && sunset && sunset <= deprecation) {
    throw new Error("Options.moduleFallbackSunset must be later than options.moduleFallbackDeprecation.");
  }
  return {deprecation, sunset};
};

// options.trustProxy: how many reverse proxies stand between the clients and the service. It is Express's
// 'trust proxy' hop count: the client's address is read that many entries from the right of X-Forwarded-For, and from
// the connection itself when it is 0. The rate limits count by that address, so the number must be the real one: with
// a proxy trusted that is not there, a client names its own address in the header (a new rate limit per request), and
// with one that is there but not trusted, every client shares the proxy's address. true reads as 1 and false as 0,
// as before the option took a number; omitted, null or '~' is 0. Booleans and numbers may be given as strings (what
// ${ENV::VAR} yields).
export const parseTrustProxy = (value: unknown): number => {
  if (value === undefined || value === null || value === "~") return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string") {
    const text = String(value).trim().toLowerCase();
    if (text === "true") return 1;
    if (text === "false") return 0;
    if (/^\d{1,3}$/.test(text)) return Number(text);
  }
  throw new Error("Options.trustProxy must be true, false or the number of reverse proxies in front of the service.");
};

// options.otpRateLimit: requests per client and minute on the endpoints that send a code or check one
// (src/middlewares/rate-limit.ts), on top of options.rateLimit, which counts every request. Omitted, null or '~': those
// endpoints have no limit of their own (undefined), as before the option existed.
export const parseOtpRateLimit = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "~") return undefined;
  const limit = typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? Number(value) : NaN;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("Options.otpRateLimit must be a positive integer.");
  }
  return limit;
};

// Who may call the service at all, ahead of the SIWE checks of each route: at most one of the two is set.
// - apiKey: the first path segment of every request, /<apiKey>/v1/... (src/index.ts)
// - bearerToken: sent as "Authorization: Bearer <bearerToken>" (src/routes/v1/index.ts)
export type ServiceAuthentication = {apiKey?: string; bearerToken?: string};

const MIN_AUTHENTICATION_SECRET_LENGTH = 16;
const AUTHENTICATION_SECRETS = {
  // unreserved URL characters, so the key needs no percent-encoding in a path
  apiKey: {pattern: /^[A-Za-z0-9._~-]+$/, characters: "letters, digits, '-', '.', '_' and '~'"},
  // the b64token of RFC 6750
  bearerToken: {pattern: /^[A-Za-z0-9._~+/-]+=*$/, characters: "letters, digits, '-', '.', '_', '~', '+', '/' and trailing '='"},
} as const;

// options.authentication: omitted or '~' for none, else {apiKey} or {bearerToken} ('~' counts as omitted).
export const parseAuthentication = (authentication: Config["options"]["authentication"]): ServiceAuthentication => {
  if (authentication === undefined || authentication === null || authentication === "~") return {};
  if (typeof authentication !== "object" || Array.isArray(authentication)) {
    throw new Error("Options.authentication must be an object with either 'apiKey' or 'bearerToken', or '~'.");
  }
  const set = (["apiKey", "bearerToken"] as const).filter((field) => ![undefined, null, "~"].includes(authentication[field]));
  if (set.length === 0) {
    throw new Error("Options.authentication must have either 'apiKey' or 'bearerToken' defined.");
  }
  if (set.length > 1) {
    throw new Error("Options.authentication cannot have both 'apiKey' and 'bearerToken' defined.");
  }
  const field = set[0];
  const value = authentication[field];
  const {pattern, characters} = AUTHENTICATION_SECRETS[field];
  // the value itself never appears in an error: it would end up in the fatal boot line
  if (typeof value !== "string" || value.length < MIN_AUTHENTICATION_SECRET_LENGTH) {
    throw new Error(`Options.authentication.${field} must be a string of at least ${MIN_AUTHENTICATION_SECRET_LENGTH} characters.`);
  }
  if (!pattern.test(value)) {
    throw new Error(`Options.authentication.${field} may only contain ${characters}.`);
  }
  return {[field]: value};
};

// What the service does with accounts that are not deployed yet (ERC-6492 signatures):
// - erc6492: whether a signature wrapped with ERC-6492 is accepted at all, on any route (src/utils/utilities.ts);
// - storeInitData: whether a registration of an undeployed account keeps its deployment call under the reserved
//   metadata keys _factory / _factoryData: "never", "with-guardian" (only when deploying it installs this service's
//   guardian on a configured module, src/utils/account-init-data.ts) or "always".
export const STORE_INIT_DATA_POLICIES = ["never", "with-guardian", "always"] as const;
export type StoreInitDataPolicy = typeof STORE_INIT_DATA_POLICIES[number];
export type CounterfactualAccounts = {erc6492: boolean; storeInitData: StoreInitDataPolicy};

const COUNTERFACTUAL_ACCOUNTS_KEYS = ["erc6492", "storeInitData"];

// options.counterfactualAccounts: omitted, null or '~' for the defaults (ERC-6492 accepted, no init data kept, what the
// service did before the option existed). Booleans may be given as "true" / "false" (what ${ENV::VAR} yields).
export const parseCounterfactualAccounts = (value: unknown): CounterfactualAccounts => {
  if (value === undefined || value === null || value === "~") return {erc6492: true, storeInitData: "never"};
  const prototype = typeof value === "object" && !Array.isArray(value) ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Options.counterfactualAccounts must be an object with 'erc6492' and 'storeInitData', or '~'.");
  }
  const section = value as Record<string, unknown>;
  for (const key of Object.keys(section)) {
    if (!COUNTERFACTUAL_ACCOUNTS_KEYS.includes(key)) {
      throw new Error(`Options.counterfactualAccounts has an unknown key '${key}'.`);
    }
  }
  let erc6492: boolean;
  if (section.erc6492 === undefined) {
    erc6492 = true;
  } else if (typeof section.erc6492 === "boolean") {
    erc6492 = section.erc6492;
  } else if (typeof section.erc6492 === "string" && ["true", "false"].includes(section.erc6492.toLowerCase())) {
    erc6492 = section.erc6492.toLowerCase() === "true";
  } else {
    throw new Error("Options.counterfactualAccounts.erc6492 must be true or false.");
  }
  const storeInitData = section.storeInitData ?? "never";
  if (!(STORE_INIT_DATA_POLICIES as readonly unknown[]).includes(storeInitData)) {
    throw new Error("Options.counterfactualAccounts.storeInitData must be 'never', 'with-guardian' or 'always'.");
  }
  if (!erc6492 && storeInitData !== "never") {
    throw new Error("Options.counterfactualAccounts.storeInitData must be 'never' when erc6492 is false.");
  }
  return {erc6492, storeInitData: storeInitData as StoreInitDataPolicy};
};

// The sponsored deployment of undeployed accounts (POST /v1/auth/accounts/deploy): the signer that pays, the factories
// whose calls it pays for, whether the deployment must install this service's guardian, the most gas one deployment
// may use, and the limits per verified target and per network over a period (in seconds).
export type DeployAccountsRateLimit = {maxPerTarget?: number; maxTotal?: number; period: number};
export type EnabledDeployAccounts = {
  enabled: true;
  signer: string;
  factories: string[]; // lower case
  requireGuardian: boolean;
  maxGas: number;
  rateLimit?: DeployAccountsRateLimit;
};
export type DeployAccounts = {enabled: false} | EnabledDeployAccounts;

const DEPLOY_ACCOUNTS_KEYS = ["enabled", "signer", "factories", "requireGuardian", "maxGas", "rateLimit"];
const DEPLOY_ACCOUNTS_RATE_LIMIT_KEYS = ["maxPerTarget", "maxTotal", "period"];
export const DEFAULT_DEPLOY_ACCOUNTS_MAX_GAS = 1_000_000;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  const prototype = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.getPrototypeOf(value) : undefined;
  return prototype === Object.prototype || prototype === null;
};

// A boolean, or "true" / "false" in any case (what ${ENV::VAR} yields); undefined when it is neither.
const parseBooleanSetting = (value: unknown): boolean | undefined => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase())) return value.toLowerCase() === "true";
  return undefined;
};

// A positive integer, or a string of digits that is one; undefined when it is neither.
const parsePositiveInteger = (value: unknown): number | undefined => {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

// networks.<name>.deployAccounts: omitted, null, '~', or enabled false (or omitted) for no sponsorship, and then nothing
// but the key names is read. Booleans and numbers may be given as strings (what ${ENV::VAR} yields). Pure: the checks
// against the rest of the configuration (the signer is declared, the network has a guardian) are made by
// Configuration.initializeNetworks.
export const parseDeployAccounts = (networkName: string, value: unknown): DeployAccounts => {
  if (value === undefined || value === null || value === "~") return {enabled: false};
  const field = `Network '${networkName}' deployAccounts`;
  if (!isPlainObject(value)) {
    throw new Error(`Network '${networkName}' 'deployAccounts' must be an object, or '~'.`);
  }
  for (const key of Object.keys(value)) {
    if (!DEPLOY_ACCOUNTS_KEYS.includes(key)) {
      throw new Error(`${field} has an unknown key '${key}'.`);
    }
  }
  const enabled = value.enabled === undefined ? false : parseBooleanSetting(value.enabled);
  if (enabled === undefined) {
    throw new Error(`${field}.enabled must be true or false.`);
  }
  if (!enabled) return {enabled: false};
  //
  const signer = value.signer;
  if (typeof signer !== "string" || signer.trim() === "") {
    throw new Error(`${field} requires a 'signer' when enabled.`);
  }
  //
  const factories = value.factories;
  if (!Array.isArray(factories) || factories.length === 0) {
    throw new Error(`${field}.factories must be a non-empty list of factory addresses.`);
  }
  const allowed: string[] = [];
  factories.forEach((factory, index) => {
    if (typeof factory !== "string" || !ethers.utils.isAddress(factory)) {
      throw new Error(`${field}.factories[${index}] must be a valid address.`);
    }
    const address = factory.toLowerCase();
    if (address === ethers.constants.AddressZero) {
      throw new Error(`${field}.factories[${index}] cannot be the zero address.`);
    }
    if (allowed.includes(address)) {
      throw new Error(`${field}.factories[${index}] is listed more than once.`);
    }
    allowed.push(address);
  });
  //
  const requireGuardian = value.requireGuardian === undefined ? true : parseBooleanSetting(value.requireGuardian);
  if (requireGuardian === undefined) {
    throw new Error(`${field}.requireGuardian must be true or false.`);
  }
  //
  const maxGas = value.maxGas === undefined ? DEFAULT_DEPLOY_ACCOUNTS_MAX_GAS : parsePositiveInteger(value.maxGas);
  if (maxGas === undefined) {
    throw new Error(`${field}.maxGas must be a positive integer.`);
  }
  //
  let rateLimit: DeployAccountsRateLimit | undefined;
  if (value.rateLimit !== undefined && value.rateLimit !== null && value.rateLimit !== "~") {
    const section = value.rateLimit;
    if (!isPlainObject(section)) {
      throw new Error(`${field}.rateLimit must be an object with 'period' and 'maxPerTarget' and / or 'maxTotal', or '~'.`);
    }
    for (const key of Object.keys(section)) {
      if (!DEPLOY_ACCOUNTS_RATE_LIMIT_KEYS.includes(key)) {
        throw new Error(`${field}.rateLimit has an unknown key '${key}'.`);
      }
    }
    if (typeof section.period !== "string") {
      throw new Error(`${field}.rateLimit requires a 'period', e.g. '1d'.`);
    }
    let period: number;
    try {
      period = periodToSeconds(section.period);
    } catch (error) {
      throw new Error(`${field}.rateLimit.period must be a duration like '30m', '24h' or '1d'.`);
    }
    if (!(period > 0)) {
      throw new Error(`${field}.rateLimit.period must be longer than zero.`);
    }
    const limits: {maxPerTarget?: number; maxTotal?: number} = {};
    for (const key of ["maxPerTarget", "maxTotal"] as const) {
      if (section[key] === undefined) continue;
      const limit = parsePositiveInteger(section[key]);
      if (limit === undefined) {
        throw new Error(`${field}.rateLimit.${key} must be a positive integer.`);
      }
      limits[key] = limit;
    }
    if (limits.maxPerTarget === undefined && limits.maxTotal === undefined) {
      throw new Error(`${field}.rateLimit requires 'maxPerTarget', 'maxTotal' or both.`);
    }
    rateLimit = {...limits, period};
  }
  return {enabled: true, signer, factories: allowed, requireGuardian, maxGas, ...(rateLimit ? {rateLimit} : {})};
};

// 'recoveryModules' lists every module the network serves and indexes, each with its own 'indexer'
// block; version and recovery period come from the pinned registry. The legacy 'recoveryModuleAddress'
// reads as a one-entry list: that module, as the fallback, indexed with the network's 'indexer' block.
export const parseRecoveryModules = (networkName: string, networkConfig: Config["networks"][string]): RecoveryModuleConfig[] => {
  if (networkConfig.recoveryModules !== undefined && networkConfig.recoveryModuleAddress !== undefined) {
    throw new Error(`Network '${networkName}' cannot have both 'recoveryModules' and 'recoveryModuleAddress'.`);
  }
  const legacy = networkConfig.recoveryModules === undefined;
  let entries: NonNullable<Config["networks"][string]["recoveryModules"]>;
  if (legacy) {
    if (!networkConfig.recoveryModuleAddress) {
      throw new Error(`Network '${networkName}' must have 'recoveryModules' (or the legacy 'recoveryModuleAddress').`);
    }
    entries = [{address: networkConfig.recoveryModuleAddress, fallback: true, indexer: networkConfig.indexer!}];
  } else {
    if (!Array.isArray(networkConfig.recoveryModules) || networkConfig.recoveryModules.length === 0) {
      throw new Error(`Network '${networkName}' 'recoveryModules' must be a non-empty list.`);
    }
    if (networkConfig.indexer !== undefined) {
      throw new Error(`Network '${networkName}' cannot have an 'indexer' block with 'recoveryModules': each module has its own.`);
    }
    entries = networkConfig.recoveryModules;
  }
  const modules: RecoveryModuleConfig[] = [];
  entries.forEach((entry, index) => {
    const field = legacy ? `Network '${networkName}'` : `Network '${networkName}' recoveryModules[${index}]`;
    const addressField = legacy ? "recoveryModuleAddress" : "address";
    if (!entry?.address || Joi.required().custom(ethereumAddress).validate(entry.address).error) {
      throw new Error(`${field} must have a valid ethereum address for '${addressField}'.`);
    }
    const variant = findRecoveryModuleVariant(entry.address);
    if (!variant) {
      throw new Error(`${field} '${entry.address}' is not a known SocialRecoveryModule deployment (see src/utils/recovery-modules.ts).`);
    }
    if (modules.some((module) => module.address === variant.address)) {
      throw new Error(`${field} '${entry.address}' is listed more than once.`);
    }
    const fallback = (entry.fallback ?? false).toString().toLowerCase() === "true";
    if (fallback && variant.version !== "0.1.0") {
      throw new Error(`${field} '${entry.address}' is a v${variant.version} module; only a v0.1.0 module can be the fallback.`);
    }
    if (!entry.indexer) {
      throw new Error(`${field} must have an 'indexer' configuration object.`);
    }
    if (entry.indexer.enabled === undefined) {
      throw new Error(`${field} 'indexer.enabled' must be a valid boolean value.`);
    }
    const startBlock = Number(entry.indexer.startBlock);
    if (isNaN(startBlock)) {
      throw new Error(`${field} 'indexer.startBlock' must be a valid number.`);
    }
    modules.push({
      address: variant.address,
      fallback,
      ...(legacy ? {legacy: true} : {}),
      indexer: {enabled: entry.indexer.enabled.toString().toLowerCase() === "true", startBlock},
    });
  });
  if (modules.filter((module) => module.fallback).length > 1) {
    throw new Error(`Network '${networkName}' can have only one fallback module.`);
  }
  return modules;
};
