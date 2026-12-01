import fs from "node:fs";
import path from "node:path";
import Mustache from "mustache";
import logger from "../../../utils/logger";
import {buildTheme, MessagesConfig, MessageTheme} from "./config";
import {MessageChannel, buildView} from "./views";
import {
  MESSAGE_TEMPLATE_IDS,
  MessageData,
  MessageTemplateId,
  NetworkResolver,
  RenderedEmail,
  TEMPLATE_FILES,
} from "./types";

const log = logger.child({component: "messages"});

// The built-in templates, shipped with the service at <project>/templates.
export const BUILT_IN_TEMPLATES_DIR = path.resolve(__dirname, "../../../../templates");

// Every file the renderer reads, relative to a templates directory. Partials are any
// email/partials/*.html file (used as {{> name}}).
const EMAIL_FILES = ["subject.txt", "preheader.txt", "body.html", "body.txt"] as const;
const LAYOUT_FILES = ["email/layout.html", "email/layout.txt"] as const;
const PARTIALS_DIR = "email/partials";

const expectedFiles = (): string[] => [
  ...LAYOUT_FILES,
  ...MESSAGE_TEMPLATE_IDS.flatMap((id) => [
    ...EMAIL_FILES.map((file) => `email/${TEMPLATE_FILES[id]}/${file}`),
    `sms/${TEMPLATE_FILES[id]}.txt`,
  ]),
];

const escapeNothing = (value: string) => value;

/**
 * Renders the messages the alert channels send, from Mustache templates: the built-in set in
 * templates/, where any file can be replaced by a file at the same path under messages.templatesDir.
 * HTML templates escape every {{value}}; text templates (subjects, plain-text bodies, SMS) do not.
 * Templates are read and parsed once, at boot, so a broken template stops the service from starting.
 */
export class MessageRenderer {
  private static _instance?: MessageRenderer;
  private readonly templates = new Map<string, string>();
  private readonly partials: Record<string, string> = {};
  private readonly theme: MessageTheme;

  private constructor(
    private readonly config: MessagesConfig,
    private readonly resolveNetwork: NetworkResolver,
    builtInDir: string,
  ) {
    this.theme = buildTheme(config.brand.primaryColor);
    const overrides: string[] = [];
    for (const file of expectedFiles()) {
      const override = config.templatesDir ? readIfExists(path.join(config.templatesDir, file)) : undefined;
      const builtIn = readIfExists(path.join(builtInDir, file));
      const template = override ?? builtIn;
      if (template === undefined) {
        throw new Error(`Message template '${file}' is missing from ${builtInDir}.`);
      }
      if (override !== undefined) overrides.push(file);
      this.templates.set(file, parse(template, override !== undefined ? path.join(config.templatesDir!, file) : file));
    }
    for (const dir of [builtInDir, config.templatesDir]) {
      if (!dir) continue;
      for (const file of listFiles(path.join(dir, PARTIALS_DIR)).filter((name) => name.endsWith(".html"))) {
        const name = file.slice(0, -".html".length);
        const location = path.join(dir, PARTIALS_DIR, file);
        this.partials[name] = parse(fs.readFileSync(location, "utf-8"), location);
        if (dir === config.templatesDir) overrides.push(`${PARTIALS_DIR}/${file}`);
      }
    }
    if (config.templatesDir) {
      // a misspelt file name would otherwise be ignored without a word
      const known = new Set([...expectedFiles(), ...Object.keys(this.partials).map((name) => `${PARTIALS_DIR}/${name}.html`)]);
      const ignored = listFilesRecursive(config.templatesDir).filter((file) => !known.has(file) && !file.endsWith(".md"));
      if (ignored.length > 0) {
        log.warn({templatesDir: config.templatesDir, ignored}, "unknown message template files ignored");
      }
      log.info({templatesDir: config.templatesDir, overrides}, "message templates overridden");
    }
  }

  /**
   * Builds the renderer from the parsed 'messages' config. Called once at boot by Configuration.
   * @param resolveNetwork Gives the display name and block explorer of a chain id.
   * @param builtInDir The built-in templates (tests and previews may point elsewhere).
   */
  public static configure(
    config: MessagesConfig,
    resolveNetwork: NetworkResolver,
    builtInDir: string = BUILT_IN_TEMPLATES_DIR,
  ): MessageRenderer {
    MessageRenderer._instance = new MessageRenderer(config, resolveNetwork, builtInDir);
    return MessageRenderer._instance;
  }

  public static instance(): MessageRenderer {
    if (!MessageRenderer._instance) {
      throw new Error("MessageRenderer not configured. Configuration must be initialized first.");
    }
    return MessageRenderer._instance;
  }

  public renderEmail<T extends MessageTemplateId>(templateId: T, data: MessageData[T], now: Date = new Date()): RenderedEmail {
    const dir = `email/${TEMPLATE_FILES[templateId]}`;
    const view = this.view(templateId, data, "email", now);
    const subject = singleLine(this.renderText(`${dir}/subject.txt`, view));
    const preheader = singleLine(this.renderText(`${dir}/preheader.txt`, view));
    const content = Mustache.render(this.template(`${dir}/body.html`), view, this.partials);
    const html = Mustache.render(this.template("email/layout.html"), {...view, subject, preheader, content}, this.partials);
    const textContent = tidyText(this.renderText(`${dir}/body.txt`, view));
    const text = tidyText(this.renderText("email/layout.txt", {...view, subject, preheader, content: textContent}));
    return {subject, html, text};
  }

  public renderSms<T extends MessageTemplateId>(templateId: T, data: MessageData[T], now: Date = new Date()): string {
    const view = this.view(templateId, data, "sms", now);
    return tidyText(this.renderText(`sms/${TEMPLATE_FILES[templateId]}.txt`, view));
  }

  private view<T extends MessageTemplateId>(templateId: T, data: MessageData[T], channel: MessageChannel, now: Date) {
    return buildView(templateId, data, {
      brand: this.config.brand,
      theme: this.theme,
      resolveNetwork: this.resolveNetwork,
      channel,
      now,
    });
  }

  private renderText(file: string, view: Record<string, unknown>): string {
    return Mustache.render(this.template(file), view, {}, {escape: escapeNothing});
  }

  private template(file: string): string {
    return this.templates.get(file)!;
  }
}

const readIfExists = (file: string): string | undefined =>
  fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf-8") : undefined;

const listFiles = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isFile()) : [];

const listFilesRecursive = (dir: string, prefix = ""): string[] =>
  fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
    entry.isDirectory()
      ? listFilesRecursive(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`]
  );

// Normalizes line endings and checks the syntax, so a broken template fails at boot with its path.
const parse = (template: string, location: string): string => {
  const normalized = template.replace(/\r\n?/g, "\n");
  try {
    Mustache.parse(normalized);
  } catch (error) {
    throw new Error(`Message template '${location}' is invalid: ${(error as Error).message}`);
  }
  return normalized;
};

const singleLine = (text: string): string => text.replace(/\s+/g, " ").trim();

// trailing spaces off, at most one blank line in a row
const tidyText = (text: string): string =>
  text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
