import { describe, expect, it } from "vitest";

import { contrastRatio, deriveTheme, normalizeBrandColor, themeStylesheet } from "../../src/theme";

const BRAND_COLORS = [
  "#2563eb",
  "#ff0000",
  "#00ff00",
  "#0000ff",
  "#ffff00",
  "#000000",
  "#ffffff",
  "#808080",
  "#AABBCC",
] as const;

const COLOR_CHANNELS = [0, 51, 102, 153, 204, 255] as const;
const BRAND_COLOR_MATRIX = COLOR_CHANNELS.flatMap((red) =>
  COLOR_CHANNELS.flatMap((green) =>
    COLOR_CHANNELS.map(
      (blue) =>
        `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`,
    ),
  ),
);

function expectReadablePalette(palette: ReturnType<typeof deriveTheme>["light"]): void {
  expect(contrastRatio(palette.text, palette.page)).toBeGreaterThanOrEqual(7);
  expect(contrastRatio(palette.text, palette.surface)).toBeGreaterThanOrEqual(7);
  expect(contrastRatio(palette.textMuted, palette.page)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.textMuted, palette.surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.border, palette.surface)).toBeGreaterThanOrEqual(3);
  for (const background of [palette.page, palette.surface]) {
    expect(contrastRatio(palette.accent, background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.accentHover, background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.focus, background)).toBeGreaterThanOrEqual(3);
  }
  expect(contrastRatio(palette.accentContrast, palette.accent)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.success, palette.successSoft)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.info, palette.infoSoft)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.warning, palette.warningSoft)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.error, palette.errorSoft)).toBeGreaterThanOrEqual(4.5);
}

describe("configurable brand theme", () => {
  it("normalizes strict six-digit hexadecimal colors", () => {
    expect(normalizeBrandColor("#AABBCC")).toBe("#aabbcc");
    for (const value of ["aabbcc", "#abc", "#aabbccdd", "#gggggg", "red", ""]) {
      expect(() => normalizeBrandColor(value)).toThrow();
    }
  });

  it.each(BRAND_COLORS)("derives readable light and dark roles from %s", (brandColor) => {
    const theme = deriveTheme(brandColor);

    expect(theme.brandColor).toBe(brandColor.toLowerCase());
    for (const palette of [theme.light, theme.dark]) {
      for (const [role, value] of Object.entries(palette)) {
        expect(value, role).toMatch(/^#[0-9a-f]{6}$/u);
      }
      expectReadablePalette(palette);
    }
  });

  it("keeps accessible roles across a 216-color RGB sampling matrix", () => {
    for (const brandColor of BRAND_COLOR_MATRIX) {
      const theme = deriveTheme(brandColor);
      expect(theme.brandColor).toBe(brandColor);
      expectReadablePalette(theme.light);
      expectReadablePalette(theme.dark);
    }
  });

  it("creates a distinct dark palette and emits theme selectors with theme-safe values", () => {
    const css = themeStylesheet("#AABBCC");

    expect(css).toContain("--brand-color: #aabbcc;");
    expect(css).toContain(':root[data-theme="light"]');
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).not.toContain("</style>");
    expect(css).not.toContain("url(");
  });

  it("keeps the default palette deterministic across releases", () => {
    expect(deriveTheme("#2563eb")).toEqual({
      brandColor: "#2563eb",
      light: {
        page: "#f9fbff",
        surface: "#fdfeff",
        surfaceMuted: "#e0eaf9",
        text: "#121b2d",
        textMuted: "#455771",
        border: "#8595ae",
        accent: "#2563eb",
        accentHover: "#1d52c6",
        accentSoft: "#e2edff",
        accentContrast: "#ffffff",
        focus: "#2563eb",
        info: "#2461e8",
        infoSoft: "#e2edff",
        success: "#067647",
        successSoft: "#e2ede7",
        warning: "#b34608",
        warningSoft: "#f6e5de",
        error: "#b42318",
        errorSoft: "#f8e5e3",
      },
      dark: {
        page: "#0c1526",
        surface: "#121c2f",
        surfaceMuted: "#1f2d46",
        text: "#e0e4ec",
        textMuted: "#9daec8",
        border: "#566883",
        accent: "#487ff1",
        accentHover: "#5d90f4",
        accentSoft: "#1b2c4e",
        accentContrast: "#000000",
        focus: "#487ff1",
        info: "#5f91f4",
        infoSoft: "#1b2c4e",
        success: "#75e0a7",
        successSoft: "#1c303d",
        warning: "#fec84b",
        warningSoft: "#2e3239",
        error: "#f97066",
        errorSoft: "#2c2737",
      },
    });
  });
});
