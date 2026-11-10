import fs from "node:fs";
import path from "node:path";
import isURL from "validator/lib/isURL";

// The optional top-level 'messages' config section: the brand the built-in templates show, and a
// directory of template files that replace the built-in ones file by file.
export interface BrandConfig {
  name: string;
  logoUrl?: string;
  logoWidth: number;
  primaryColor: string;
  websiteUrl?: string;
  appUrl?: string;
  supportEmail?: string;
  footerText?: string;
}

export interface MessagesConfig {
  brand: BrandConfig;
  // absolute path of the override directory
  templatesDir?: string;
}

export type RawMessagesConfig = {
  brand?: Partial<Record<keyof BrandConfig, unknown>>;
  templatesDir?: unknown;
} | string | undefined;

export const DEFAULT_BRAND: BrandConfig = {
  name: "Safe Recovery",
  logoWidth: 120,
  primaryColor: "#4f46e5",
};

const BRAND_KEYS: (keyof BrandConfig)[] = [
  "name", "logoUrl", "logoWidth", "primaryColor", "websiteUrl", "appUrl", "supportEmail", "footerText",
];
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const EMAIL = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]{2,}$/;

/**
 * Parses and validates the 'messages' section. Omitted or "~": the default brand and the built-in
 * templates. Unknown keys are rejected so a misspelt option fails at boot instead of being ignored.
 * @param raw The section as written in config.json (env placeholders already resolved).
 * @param legacySupportEmail options.supportEmail, used when brand.supportEmail is not set.
 * @param baseDir The directory a relative templatesDir is resolved against (the working directory).
 */
export const parseMessagesConfig = (
  raw: RawMessagesConfig,
  legacySupportEmail?: string,
  baseDir: string = process.cwd(),
): MessagesConfig => {
  if (raw === undefined || raw === "~") {
    return {brand: {...DEFAULT_BRAND, supportEmail: legacySupportEmail}};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("'messages' must be an object (or '~').");
  }
  rejectUnknownKeys(raw, ["brand", "templatesDir"], "messages");
  const brand = parseBrand(raw.brand, legacySupportEmail);
  let templatesDir: string | undefined;
  if (raw.templatesDir !== undefined && raw.templatesDir !== "~") {
    if (typeof raw.templatesDir !== "string" || raw.templatesDir.trim() === "") {
      throw new Error("messages.templatesDir must be a non-empty string (a directory path).");
    }
    templatesDir = path.resolve(baseDir, raw.templatesDir.trim());
    if (!fs.existsSync(templatesDir) || !fs.statSync(templatesDir).isDirectory()) {
      throw new Error(`messages.templatesDir '${raw.templatesDir}' is not a directory (resolved to '${templatesDir}').`);
    }
  }
  return {brand, templatesDir};
};

const parseBrand = (raw: unknown, legacySupportEmail?: string): BrandConfig => {
  const brand: BrandConfig = {...DEFAULT_BRAND, supportEmail: legacySupportEmail};
  if (raw === undefined || raw === "~") return brand;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("messages.brand must be an object.");
  }
  rejectUnknownKeys(raw, BRAND_KEYS, "messages.brand");
  const value = raw as Record<string, unknown>;
  const text = (key: keyof BrandConfig, maxLength: number): string | undefined => {
    const field = value[key];
    if (field === undefined || field === "~") return undefined;
    if (typeof field !== "string" || field.trim() === "" || field.trim().length > maxLength) {
      throw new Error(`messages.brand.${key} must be a non-empty string of at most ${maxLength} characters.`);
    }
    return field.trim();
  };
  const url = (key: keyof BrandConfig, protocols: string[]): string | undefined => {
    const field = text(key, 2048);
    if (field === undefined) return undefined;
    if (!isURL(field, {protocols, require_protocol: true})) {
      throw new Error(`messages.brand.${key} must be an absolute ${protocols.join(" or ")} URL.`);
    }
    return field;
  };

  brand.name = text("name", 64) ?? brand.name;
  // images over http are blocked by most mail clients
  brand.logoUrl = url("logoUrl", ["https"]);
  brand.websiteUrl = url("websiteUrl", ["https", "http"]);
  brand.appUrl = url("appUrl", ["https", "http"]);
  brand.footerText = text("footerText", 500);

  if (value.logoWidth !== undefined && value.logoWidth !== "~") {
    const width = Number(value.logoWidth);
    if (!Number.isInteger(width) || width < 16 || width > 520) {
      throw new Error("messages.brand.logoWidth must be a whole number of pixels between 16 and 520.");
    }
    brand.logoWidth = width;
  }

  const primaryColor = text("primaryColor", 7);
  if (primaryColor !== undefined) {
    if (!HEX_COLOR.test(primaryColor)) {
      throw new Error("messages.brand.primaryColor must be a hex color such as '#4f46e5'.");
    }
    brand.primaryColor = primaryColor;
  }

  const supportEmail = text("supportEmail", 254);
  if (supportEmail !== undefined) {
    if (!EMAIL.test(supportEmail)) {
      throw new Error("messages.brand.supportEmail must be an email address.");
    }
    brand.supportEmail = supportEmail;
  }
  return brand;
};

const rejectUnknownKeys = (value: object, allowed: readonly string[], where: string) => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown key${unknown.length === 1 ? "" : "s"} in ${where}: ${unknown.join(", ")} (allowed: ${allowed.join(", ")}).`);
  }
};

// The colors and fonts the templates use ({{theme.*}}). The primary colors derive from the brand
// color, so one setting restyles every message; the rest is a fixed neutral palette.
const PALETTE = {
  page: "#f2f4f7",
  card: "#ffffff",
  panel: "#f9fafb",
  border: "#eaecf0",
  ink: "#101828",
  text: "#344054",
  muted: "#667085",
  danger: "#b42318",
  dangerSoft: "#fef3f2",
  dangerBorder: "#fecdca",
  warning: "#b54708",
  warningSoft: "#fffaeb",
  warningBorder: "#fedf89",
  success: "#067647",
  successSoft: "#ecfdf3",
  successBorder: "#abefc6",
  // unquoted names are valid CSS and need no escaping in a style attribute
  font: "-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif",
  mono: "ui-monospace,SFMono-Regular,Menlo,Consolas,Liberation Mono,monospace",
};

export type MessageTheme = typeof PALETTE & {
  // fills: buttons, the brand mark
  primary: string;
  // text and links in the brand color: the primary color, darkened until it reads on white (WCAG AA)
  primaryText: string;
  // text drawn on the primary color: white or near-black, whichever reads better
  onPrimary: string;
  // a light tint of the primary color, for the code box and highlights
  primarySoft: string;
  primaryBorder: string;
};

export const buildTheme = (primaryColor: string): MessageTheme => {
  const primary = normalizeHex(primaryColor);
  const rgb = hexToRgb(primary);
  const onPrimary = contrastRatio(rgb, [255, 255, 255]) >= contrastRatio(rgb, [16, 24, 40]) ? "#ffffff" : PALETTE.ink;
  let text = rgb;
  for (let step = 0; step < 30 && contrastRatio(text, [255, 255, 255]) < 4.5; step++) {
    text = mix(text, [0, 0, 0], 0.08);
  }
  return {
    ...PALETTE,
    primary,
    primaryText: rgbToHex(text),
    onPrimary,
    primarySoft: rgbToHex(mix(rgb, [255, 255, 255], 0.93)),
    primaryBorder: rgbToHex(mix(rgb, [255, 255, 255], 0.75)),
  };
};

type Rgb = [number, number, number];

const normalizeHex = (hex: string): string => {
  const digits = hex.replace("#", "").toLowerCase();
  return "#" + (digits.length === 3 ? digits.split("").map((d) => d + d).join("") : digits);
};

const hexToRgb = (hex: string): Rgb => {
  const value = parseInt(normalizeHex(hex).slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
};

const rgbToHex = (rgb: Rgb): string =>
  "#" + rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("");

// weight is the share of `other`
const mix = (rgb: Rgb, other: Rgb, weight: number): Rgb =>
  rgb.map((channel, i) => channel * (1 - weight) + other[i] * weight) as Rgb;

// WCAG 2 relative luminance and contrast ratio
const luminance = (rgb: Rgb): number => {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrastRatio = (a: Rgb, b: Rgb): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};
