export const DEFAULT_BRAND_COLOR = "#2563eb";
export const THEME_STYLESHEET_PATH = "/_site/theme.css";

const BRAND_COLOR_PATTERN = /^#[0-9a-f]{6}$/iu;
const WHITE = "#ffffff";
const BLACK = "#000000";

type ColorRole =
  | "page"
  | "surface"
  | "surfaceMuted"
  | "text"
  | "textMuted"
  | "border"
  | "accent"
  | "accentHover"
  | "accentSoft"
  | "accentContrast"
  | "focus"
  | "success"
  | "successSoft"
  | "info"
  | "infoSoft"
  | "warning"
  | "warningSoft"
  | "error"
  | "errorSoft";

export type ColorPalette = Readonly<Record<ColorRole, string>>;

export interface ThemePalette {
  readonly brandColor: string;
  readonly light: ColorPalette;
  readonly dark: ColorPalette;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

interface Oklab {
  readonly l: number;
  readonly a: number;
  readonly b: number;
}

function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function hexToRgb(value: string): Rgb {
  return {
    r: Number.parseInt(value.slice(1, 3), 16) / 255,
    g: Number.parseInt(value.slice(3, 5), 16) / 255,
    b: Number.parseInt(value.slice(5, 7), 16) / 255,
  };
}

function channelToHex(value: number): string {
  return Math.round(clamp(value) * 255)
    .toString(16)
    .padStart(2, "0");
}

function rgbToHex({ r, g, b }: Rgb): string {
  return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;
}

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}

function rgbToOklab(rgb: Rgb): Oklab {
  const red = srgbToLinear(rgb.r);
  const green = srgbToLinear(rgb.g);
  const blue = srgbToLinear(rgb.b);
  const l = 0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue;
  const m = 0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue;
  const s = 0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue;
  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);
  return {
    l: 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot,
  };
}

function oklabToRgb(color: Oklab): Rgb {
  const lRoot = color.l + 0.3963377774 * color.a + 0.2158037573 * color.b;
  const mRoot = color.l - 0.1055613458 * color.a - 0.0638541728 * color.b;
  const sRoot = color.l - 0.0894841775 * color.a - 1.291485548 * color.b;
  const l = lRoot ** 3;
  const m = mRoot ** 3;
  const s = sRoot ** 3;
  return {
    r: linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}

function mixOklab(from: string, to: string, amount: number): string {
  const start = rgbToOklab(hexToRgb(from));
  const end = rgbToOklab(hexToRgb(to));
  return rgbToHex(
    oklabToRgb({
      l: start.l + (end.l - start.l) * amount,
      a: start.a + (end.a - start.a) * amount,
      b: start.b + (end.b - start.b) * amount,
    }),
  );
}

function relativeLuminance(color: string): number {
  const rgb = hexToRgb(color);
  return 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);
}

export function contrastRatio(first: string, second: string): number {
  const lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
  const darker = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

function ensureContrast(color: string, backgrounds: readonly string[], minimum: number): string {
  if (backgrounds.every((background) => contrastRatio(color, background) >= minimum)) {
    return color;
  }

  const candidates = [BLACK, WHITE].sort((left, right) => {
    const leftMinimum = Math.min(
      ...backgrounds.map((background) => contrastRatio(left, background)),
    );
    const rightMinimum = Math.min(
      ...backgrounds.map((background) => contrastRatio(right, background)),
    );
    return rightMinimum - leftMinimum;
  });

  for (const target of candidates) {
    for (let step = 1; step <= 1000; step += 1) {
      const candidate = mixOklab(color, target, step / 1000);
      if (backgrounds.every((background) => contrastRatio(candidate, background) >= minimum)) {
        return candidate;
      }
    }
  }

  return candidates[0] ?? color;
}

function readableTextColor(background: string): string {
  return contrastRatio(background, WHITE) >= contrastRatio(background, BLACK) ? WHITE : BLACK;
}

function softColor(surface: string, color: string, amount: number): string {
  return mixOklab(surface, color, amount);
}

function interactiveRoles(brandColor: string, page: string, surface: string, dark: boolean) {
  const accent = ensureContrast(brandColor, [page, surface], 4.5);
  const accentContrast = readableTextColor(accent);
  const hoverTarget = accentContrast === WHITE ? BLACK : WHITE;
  const accentHover = ensureContrast(mixOklab(accent, hoverTarget, 0.12), [page, surface], 4.5);
  const focus = ensureContrast(accent, [page, surface], 3);
  return {
    accent,
    accentHover,
    accentSoft: softColor(surface, accent, dark ? 0.18 : 0.12),
    accentContrast,
    focus,
  };
}

function semanticRoles(
  surface: string,
  seeds: Readonly<Pick<ColorPalette, "success" | "warning" | "error">>,
): Pick<
  ColorPalette,
  "success" | "successSoft" | "warning" | "warningSoft" | "error" | "errorSoft"
> {
  const successBase = ensureContrast(seeds.success, [surface], 4.5);
  const successSoft = softColor(surface, successBase, 0.12);
  const warningBase = ensureContrast(seeds.warning, [surface], 4.5);
  const warningSoft = softColor(surface, warningBase, 0.14);
  const errorBase = ensureContrast(seeds.error, [surface], 4.5);
  const errorSoft = softColor(surface, errorBase, 0.12);
  return {
    success: ensureContrast(successBase, [successSoft], 4.5),
    successSoft,
    warning: ensureContrast(warningBase, [warningSoft], 4.5),
    warningSoft,
    error: ensureContrast(errorBase, [errorSoft], 4.5),
    errorSoft,
  };
}

function deriveLight(brandColor: string): ColorPalette {
  const page = mixOklab(WHITE, brandColor, 0.025);
  const surface = mixOklab(WHITE, brandColor, 0.008);
  const surfaceMuted = mixOklab("#f1f5f9", brandColor, 0.08);
  const text = ensureContrast(mixOklab("#111827", brandColor, 0.035), [page, surface], 7);
  const textMuted = ensureContrast(mixOklab("#475569", brandColor, 0.06), [page, surface], 4.5);
  const border = ensureContrast(mixOklab("#cbd5e1", brandColor, 0.16), [surface], 3);
  const interactive = interactiveRoles(brandColor, page, surface, false);
  const info = ensureContrast(interactive.accent, [interactive.accentSoft], 4.5);
  const semantic = semanticRoles(surface, {
    success: "#067647",
    warning: "#b54708",
    error: "#b42318",
  });
  return {
    page,
    surface,
    surfaceMuted,
    text,
    textMuted,
    border,
    ...interactive,
    info,
    infoSoft: interactive.accentSoft,
    ...semantic,
  };
}

function deriveDark(brandColor: string): ColorPalette {
  const page = mixOklab("#0b1220", brandColor, 0.035);
  const surface = mixOklab("#111827", brandColor, 0.05);
  const surfaceMuted = mixOklab("#1e293b", brandColor, 0.07);
  const text = ensureContrast(mixOklab("#e5e7eb", brandColor, 0.025), [page, surface], 7);
  const textMuted = ensureContrast(mixOklab("#a3b1c6", brandColor, 0.05), [page, surface], 4.5);
  const border = ensureContrast(mixOklab("#334155", brandColor, 0.12), [surface], 3);
  const interactive = interactiveRoles(brandColor, page, surface, true);
  const info = ensureContrast(interactive.accent, [interactive.accentSoft], 4.5);
  const semantic = semanticRoles(surface, {
    success: "#75e0a7",
    warning: "#fec84b",
    error: "#f97066",
  });
  return {
    page,
    surface,
    surfaceMuted,
    text,
    textMuted,
    border,
    ...interactive,
    info,
    infoSoft: interactive.accentSoft,
    ...semantic,
  };
}

const themeCache = new Map<string, ThemePalette>();

export function normalizeBrandColor(value: string): string {
  if (!BRAND_COLOR_PATTERN.test(value)) {
    throw new TypeError("Brand color must be a six-digit hexadecimal color");
  }
  return value.toLowerCase();
}

export function deriveTheme(brandColorInput: string): ThemePalette {
  const brandColor = normalizeBrandColor(brandColorInput);
  const cached = themeCache.get(brandColor);
  if (cached !== undefined) {
    return cached;
  }
  const theme = Object.freeze({
    brandColor,
    light: Object.freeze(deriveLight(brandColor)),
    dark: Object.freeze(deriveDark(brandColor)),
  });
  themeCache.set(brandColor, theme);
  return theme;
}

function cssVariables(palette: ColorPalette): string {
  const values: readonly [string, string][] = [
    ["page", palette.page],
    ["surface", palette.surface],
    ["surface-muted", palette.surfaceMuted],
    ["text", palette.text],
    ["text-muted", palette.textMuted],
    ["border", palette.border],
    ["accent", palette.accent],
    ["accent-hover", palette.accentHover],
    ["accent-soft", palette.accentSoft],
    ["accent-contrast", palette.accentContrast],
    ["focus", palette.focus],
    ["success", palette.success],
    ["success-soft", palette.successSoft],
    ["info", palette.info],
    ["info-soft", palette.infoSoft],
    ["warning", palette.warning],
    ["warning-soft", palette.warningSoft],
    ["error", palette.error],
    ["error-soft", palette.errorSoft],
  ];
  return values.map(([name, value]) => `  --${name}: ${value};`).join("\n");
}

export function themeStylesheet(brandColorInput: string): string {
  const theme = deriveTheme(brandColorInput);
  const rootVariables = `  --brand-color: ${theme.brandColor};\n${cssVariables(theme.light)}`;
  return `:root {\n${rootVariables}\n}\n\n:root[data-theme="light"] {\n  color-scheme: light;\n${cssVariables(theme.light)}\n}\n\n:root[data-theme="dark"] {\n  color-scheme: dark;\n${cssVariables(theme.dark)}\n}\n\n@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]):not([data-theme="dark"]) {\n${cssVariables(
    theme.dark,
  )
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}\n  }\n}\n`;
}
