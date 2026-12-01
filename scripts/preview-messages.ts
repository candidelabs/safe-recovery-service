// Renders every email and SMS with sample data, using the 'messages' section of a config file, so
// templates and brand settings can be checked in a browser before they reach anyone's inbox.
//
//   bun run messages:preview [--config config.json] [--out build/message-previews]
//
// Open <out>/index.html. Without a config file (or a 'messages' section) the defaults are shown.
import fs from "node:fs";
import path from "node:path";
import {parseMessagesConfig, RawMessagesConfig} from "../src/models/alert/messages/config";
import {MessageRenderer} from "../src/models/alert/messages/renderer";
import {MESSAGE_SAMPLES, SAMPLE_NETWORKS, SAMPLE_NOW} from "../src/models/alert/messages/samples";
import {NetworkInfo} from "../src/models/alert/messages/types";

const argument = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const configPath = path.resolve(argument("config", "config.json"));
const outDir = path.resolve(argument("out", "build/message-previews"));

type PreviewConfig = {
  options?: {supportEmail?: string};
  messages?: RawMessagesConfig;
  networks?: Record<string, {chainId?: string | number; blockExplorerUrl?: string}>;
};

// ${ENV::NAME} placeholders, resolved as the service does (bun loads .env)
const resolveEnv = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null).replace(
  /\$\{ENV::([A-Za-z_][A-Za-z0-9_]*)\}/g,
  (_, name: string) => {
    const resolved = process.env[name];
    if (!resolved) throw new Error(`Environment variable '${name}' is not set.`);
    return JSON.stringify(resolved).slice(1, -1);
  },
)) ?? undefined;

// Only the values the preview reads are resolved, so a variable named elsewhere in the file (a signer key, an RPC
// URL) need not be set to preview the messages.
const readConfig = (file: string): PreviewConfig => {
  if (!fs.existsSync(file)) return {};
  const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as PreviewConfig;
  const networks: NonNullable<PreviewConfig["networks"]> = {};
  for (const [name, network] of Object.entries(raw.networks ?? {})) {
    networks[name] = resolveEnv({chainId: network?.chainId, blockExplorerUrl: network?.blockExplorerUrl});
  }
  return {
    options: {supportEmail: resolveEnv(raw.options?.supportEmail)},
    messages: resolveEnv(raw.messages),
    networks,
  };
};

const config = readConfig(configPath);

const titleCase = (name: string) => name.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const networks: Record<number, NetworkInfo> = {...SAMPLE_NETWORKS};
for (const [name, network] of Object.entries(config.networks ?? {})) {
  const chainId = Number(network.chainId);
  if (!Number.isNaN(chainId)) {
    networks[chainId] = {name: titleCase(name), blockExplorerUrl: network.blockExplorerUrl ?? networks[chainId]?.blockExplorerUrl};
  }
}

const messages = parseMessagesConfig(config.messages, config.options?.supportEmail, path.dirname(configPath));
const renderer = MessageRenderer.configure(messages, (chainId) => networks[chainId]);

fs.mkdirSync(outDir, {recursive: true});
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cards: string[] = [];
const sms: string[] = [];
for (const sample of MESSAGE_SAMPLES) {
  const email = renderer.renderEmail(sample.templateId, sample.data, SAMPLE_NOW);
  fs.writeFileSync(path.join(outDir, `${sample.name}.html`), email.html);
  fs.writeFileSync(path.join(outDir, `${sample.name}.txt`), `Subject: ${email.subject}\n\n${email.text}\n`);
  const text = renderer.renderSms(sample.templateId, sample.data, SAMPLE_NOW);
  sms.push(`=== ${sample.name} (${text.length} characters)\n${text}\n`);
  cards.push(`<section>
  <h2>${escape(sample.name)}</h2>
  <p class="subject"><b>Subject:</b> ${escape(email.subject)}<br><b>SMS:</b> ${escape(text)}</p>
  <p class="links"><a href="${sample.name}.html" target="_blank">HTML</a> · <a href="${sample.name}.txt" target="_blank">Plain text</a></p>
  <iframe src="${sample.name}.html" title="${escape(sample.name)}" loading="lazy"></iframe>
</section>`);
}
fs.writeFileSync(path.join(outDir, "sms.txt"), sms.join("\n"));
fs.writeFileSync(path.join(outDir, "index.html"), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Message previews</title>
<style>
  body { margin: 0; padding: 32px; background: #e4e7ec; font: 14px/1.5 -apple-system, Segoe UI, Roboto, sans-serif; color: #101828; }
  h1 { margin: 0 0 4px; font-size: 22px; } .meta { margin: 0 0 24px; color: #475467; }
  main { display: grid; grid-template-columns: repeat(auto-fill, minmax(660px, 1fr)); gap: 24px; }
  section { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 1px 2px rgba(16, 24, 40, .06); }
  h2 { margin: 0 0 6px; font-size: 15px; } .subject { margin: 0 0 6px; color: #344054; } .links { margin: 0 0 12px; }
  iframe { width: 100%; height: 980px; border: 1px solid #eaecf0; border-radius: 8px; }
</style></head>
<body><h1>Message previews</h1>
<p class="meta">Brand: ${escape(messages.brand.name)} · templates: ${escape(messages.templatesDir ?? "built-in")} · config: ${escape(fs.existsSync(configPath) ? configPath : "none (defaults)")}</p>
<main>${cards.join("\n")}</main></body></html>
`);
process.stdout.write(`Rendered ${MESSAGE_SAMPLES.length} messages to ${outDir}\nOpen ${path.join(outDir, "index.html")}\n`);
