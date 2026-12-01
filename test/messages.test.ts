import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {buildTheme, DEFAULT_BRAND, parseMessagesConfig} from "../src/models/alert/messages/config";
import {BUILT_IN_TEMPLATES_DIR, MessageRenderer} from "../src/models/alert/messages/renderer";
import {MESSAGE_SAMPLES, SAMPLE_NETWORKS, SAMPLE_NOW, SAMPLE_OTP} from "../src/models/alert/messages/samples";
import {MessagesConfig} from "../src/models/alert/messages/config";

// Needs neither Docker nor a chain: renders the templates in templates/ with the sample data.

const resolveNetwork = (chainId: number) => SAMPLE_NETWORKS[chainId];
const configure = (messages: MessagesConfig = parseMessagesConfig(undefined)) =>
  MessageRenderer.configure(messages, resolveNetwork);
const sample = (name: string) => MESSAGE_SAMPLES.find((s) => s.name === name)!;
const email = (renderer: MessageRenderer, name: string) =>
  renderer.renderEmail(sample(name).templateId, sample(name).data, SAMPLE_NOW);
const sms = (renderer: MessageRenderer, name: string) =>
  renderer.renderSms(sample(name).templateId, sample(name).data, SAMPLE_NOW);

// The text an inbox preview (or Mailpit's snippet) could take from the HTML, worst case: tags dropped,
// <title> and <style> contents kept, numeric entities decoded.
const visibleText = (html: string) => html
  .replace(/<!--[\s\S]*?-->/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
  .replace(/\s+/g, " ");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "messages-test-"));
const writeFile = (root: string, file: string, contents: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
  fs.writeFileSync(path.join(root, file), contents);
};

describe("built-in message templates", () => {
  const renderer = configure();

  it("render every sample for email and SMS without leftover tags", () => {
    for (const {name} of MESSAGE_SAMPLES) {
      const {subject, html, text} = email(renderer, name);
      const message = sms(renderer, name);
      expect(subject).not.toBe("");
      expect(subject).not.toMatch(/\n/);
      expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
      expect(text).not.toBe("");
      expect(message).not.toBe("");
      for (const output of [subject, html, text, message]) {
        expect(output).not.toMatch(/\{\{|\}\}/);
      }
    }
  });

  it("put the code before any other six digits in the OTP emails", () => {
    for (const name of ["auth-registration-otp", "signature-request-otp", "alert-subscription-otp", "target-verification-otp"]) {
      const {html, text} = email(renderer, name);
      expect(/\d{6}/.exec(visibleText(html))?.[0]).toBe(SAMPLE_OTP);
      expect(/\d{6}/.exec(text)?.[0]).toBe(SAMPLE_OTP);
      expect(sms(renderer, name)).toContain(SAMPLE_OTP);
    }
  });

  it("show the brand in the target verification code, and no account or chain", () => {
    const branded = configure(parseMessagesConfig({brand: {name: "Acme"}}));
    const {subject, text} = email(branded, "target-verification-otp");
    expect(subject).toBe("Your Acme verification code");
    expect(text).toContain("Someone asked to verify this address with Acme. Your code is:");
    expect(text).not.toMatch(/0x[0-9a-fA-F]{40}|Account:|Network:/);
    expect(sms(branded, "target-verification-otp")).toBe(
      `${SAMPLE_OTP} is your Acme code to verify this number for your accounts. It does not approve a recovery. Expires in 10 min. Never share it.`,
    );
  });

  it("keep SMS to ASCII, so no message falls back to UCS-2", () => {
    for (const {name} of MESSAGE_SAMPLES) {
      expect(sms(renderer, name)).toMatch(/^[\n\x20-\x7e]*$/);
    }
  });

  it("pick the subject from the most serious event of the batch", () => {
    expect(email(renderer, "notification-recovery-started").subject).toBe("Security alert: a recovery was started on your account");
    expect(email(renderer, "notification-recovery-completed").subject).toBe("Security alert: your account was recovered");
    expect(email(renderer, "notification-recovery-canceled").subject).toBe("A recovery on your account was canceled");
    expect(email(renderer, "notification-guardians-changed").subject).toBe("Your account's recovery settings changed");
    expect(email(renderer, "notification-batch").subject).toBe("Security alert: a recovery was started on your account");
  });

  it("show the recovery with full checksummed addresses and explorer links", () => {
    const {html, text} = email(renderer, "notification-recovery-started");
    expect(html).toContain("Recovery started");
    expect(html).toContain("0x2F9E4D1C8b7a6F5E4D3c2B1a0F9E8D7C6B5A4f3E");
    expect(html).toContain("https:&#x2F;&#x2F;sepolia.etherscan.io&#x2F;tx&#x2F;0x9f8e7d6c5b4a3928");
    expect(html).toContain("17 Nov 2026, 14:05 UTC");
    expect(text).toContain("https://sepolia.etherscan.io/tx/0x9f8e7d6c5b4a3928");
    expect(email(renderer, "notification-recovery-completed").html).toContain("Recovery completed");
  });

  it("render guardian changes", () => {
    const {html} = email(renderer, "notification-guardians-changed");
    expect(html).toContain("Added");
    expect(html).toContain("0xD4c3B2A1f0e9d8C7B6a5F4e3d2c1b0A9F8e7D6c5");
    expect(html).toContain("Removed");
    expect(html).toContain("0xA1B2c3d4e5F6A7B8c9D0E1F2A3b4C5D6E7f8A9B0");
    expect(html).toContain("Current guardians (2)");
    expect(sms(renderer, "notification-guardians-changed")).toContain("1 added, 1 removed");
  });

  it("render rows written before details existed from their plain-text summary", () => {
    const {subject, html, text} = email(renderer, "notification-legacy-row");
    expect(subject).toBe("Security alert: a recovery was started on your account");
    expect(html).toContain("RECOVERY EXECUTED");
    expect(html).toContain("Ethereum");
    expect(text).toContain("Guardian Approvals: 1");
  });

  it("fill with the brand color and write text in its readable variant", () => {
    const theme = buildTheme("#f5b301");
    const branded = configure(parseMessagesConfig({brand: {primaryColor: "#f5b301", appUrl: "https://app.acme.example"}}));
    const {html} = email(branded, "notification-recovery-started");
    expect(html).toContain(`bgcolor="${theme.primary}"`);
    expect(html).toContain(`background-color:${theme.primary};`);
    expect(html).toContain(`color:${theme.onPrimary};`);
    expect(html).toContain(`color:${theme.primaryText};`);
    expect(html).not.toContain(`background-color:${theme.primaryText}`);
  });

  it("leave out the brand links that are not configured", () => {
    const {html, text} = email(renderer, "notification-recovery-started");
    expect(html).not.toContain("mailto:");
    expect(html).not.toContain("Open Safe Recovery");
    expect(text).not.toContain("Support:");
  });
});

describe("message escaping", () => {
  it("escapes values in HTML and keeps them as written in text", () => {
    const messages = parseMessagesConfig({brand: {name: "<b>Evil & Co</b>"}});
    const renderer = configure(messages);
    const {subject, html, text} = email(renderer, "auth-registration-otp");
    expect(html).not.toContain("<b>Evil");
    expect(html).toContain("&lt;b&gt;Evil &amp; Co");
    expect(subject).toBe("Confirm your recovery email for <b>Evil & Co</b>");
    expect(text).toContain("<b>Evil & Co</b>");
  });

  it("escapes data from a stored summary", () => {
    const renderer = configure();
    const {html} = renderer.renderEmail("notification", {
      summaries: [{header: "<script>alert(1)</script>", critical: "RECOVERY CANCELED\n<img src=x>"}],
    }, SAMPLE_NOW);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("parseMessagesConfig", () => {
  it("uses the defaults and options.supportEmail when the section is omitted", () => {
    expect(parseMessagesConfig(undefined, "help@example.com")).toEqual({
      brand: {...DEFAULT_BRAND, supportEmail: "help@example.com"},
    });
    expect(parseMessagesConfig("~").brand).toEqual({...DEFAULT_BRAND, supportEmail: undefined});
  });

  it("reads the brand", () => {
    const {brand} = parseMessagesConfig({
      brand: {
        name: " Acme ",
        logoUrl: "https://acme.example/logo.png",
        logoWidth: "96",
        primaryColor: "#0E9384",
        websiteUrl: "https://acme.example",
        appUrl: "https://app.acme.example",
        supportEmail: "support@acme.example",
        footerText: "Acme Ltd",
      },
    }, "legacy@example.com");
    expect(brand).toEqual({
      name: "Acme",
      logoUrl: "https://acme.example/logo.png",
      logoWidth: 96,
      primaryColor: "#0E9384",
      websiteUrl: "https://acme.example",
      appUrl: "https://app.acme.example",
      supportEmail: "support@acme.example",
      footerText: "Acme Ltd",
    });
  });

  it.each([
    [{brand: {primaryColour: "#000000"}}, /Unknown key in messages.brand: primaryColour/],
    [{theme: {}}, /Unknown key in messages: theme/],
    [{brand: {primaryColor: "indigo"}}, /primaryColor must be a hex color/],
    [{brand: {logoUrl: "http://acme.example/logo.png"}}, /logoUrl must be an absolute https URL/],
    [{brand: {websiteUrl: "acme.example"}}, /websiteUrl must be an absolute https or http URL/],
    [{brand: {logoWidth: 12.5}}, /logoWidth must be a whole number/],
    [{brand: {supportEmail: "support"}}, /supportEmail must be an email address/],
    [{brand: {name: ""}}, /name must be a non-empty string/],
    [{brand: []}, /messages.brand must be an object/],
    [[], /'messages' must be an object/],
    [{templatesDir: "./does-not-exist"}, /is not a directory/],
  ])("rejects %j", (raw, error) => {
    expect(() => parseMessagesConfig(raw as never)).toThrow(error);
  });

  it("resolves templatesDir against the given directory", () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, "custom"));
    expect(parseMessagesConfig({templatesDir: "custom"}, undefined, root).templatesDir).toBe(path.join(root, "custom"));
  });
});

describe("buildTheme", () => {
  it("picks readable text for the brand color", () => {
    expect(buildTheme("#4f46e5")).toMatchObject({primary: "#4f46e5", primaryText: "#4f46e5", onPrimary: "#ffffff"});
    const light = buildTheme("#F5B301");
    expect(light.primary).toBe("#f5b301");
    expect(light.onPrimary).toBe("#101828");
    expect(light.primaryText).not.toBe("#f5b301");
    expect(buildTheme("#abc").primary).toBe("#aabbcc");
  });
});

describe("templates directory", () => {
  it("replaces built-in templates file by file", () => {
    const root = tempDir();
    writeFile(root, "email/notification/subject.txt", "[{{brand.name}}] {{#headline.recoveryExecuted}}Recovery started{{/headline.recoveryExecuted}}");
    writeFile(root, "email/partials/never-share.html", "<p>Custom warning for {{brand.name}}</p>");
    writeFile(root, "sms/auth-registration-otp.txt", "Code: {{otp}}");
    const renderer = configure(parseMessagesConfig({templatesDir: root}));
    expect(email(renderer, "notification-recovery-started").subject).toBe("[Safe Recovery] Recovery started");
    expect(email(renderer, "auth-registration-otp").html).toContain("<p>Custom warning for Safe Recovery</p>");
    expect(sms(renderer, "auth-registration-otp")).toBe(`Code: ${SAMPLE_OTP}`);
    // everything else is still the built-in template
    expect(email(renderer, "notification-recovery-started").html).toContain("Recovery started");
    expect(sms(renderer, "alert-subscription-otp")).toContain("security alerts");
  });

  it("fails at configuration on a broken template, naming it", () => {
    const root = tempDir();
    writeFile(root, "email/notification/body.html", "{{#summaries}}unclosed");
    expect(() => configure(parseMessagesConfig({templatesDir: root})))
      .toThrow(/Message template '.*notification.body\.html' is invalid/);
  });

  it("ignores unknown files", () => {
    const root = tempDir();
    writeFile(root, "email/notification/subjet.txt", "typo");
    expect(() => configure(parseMessagesConfig({templatesDir: root}))).not.toThrow();
  });

  it("requires the full built-in set", () => {
    const root = tempDir();
    writeFile(root, "email/layout.html", "{{{content}}}");
    expect(() => MessageRenderer.configure(parseMessagesConfig(undefined), resolveNetwork, root))
      .toThrow(/Message template 'email\/layout.txt' is missing/);
  });

  it("ships the built-in templates next to the source", () => {
    expect(fs.existsSync(path.join(BUILT_IN_TEMPLATES_DIR, "email", "layout.html"))).toBe(true);
  });
});
