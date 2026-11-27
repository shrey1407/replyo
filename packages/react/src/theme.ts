/**
 * Themes (like RainbowKit's): a theme is a set of `--replyo-*` CSS variables, set on the kit's
 * own elements only, so the host app's styles and ours never mix (EC-R08).
 */

export type ThemeVars = Readonly<Record<`--replyo-${string}`, string>>;

export interface Theme {
  /** The variables for light (or the only) mode. */
  vars: ThemeVars;
  /** autoTheme(): used instead when the device prefers dark. */
  darkVars?: ThemeVars;
}

export interface ThemeOptions {
  /** Buttons, the launcher and the visitor's messages. Default: indigo. */
  accentColor?: string;
  /** Text on the accent colour. */
  accentColorForeground?: string;
  /** Corner roundness: a preset or any CSS length. */
  radius?: 'none' | 'small' | 'medium' | 'large' | (string & {});
  /** The font: a preset or any CSS font-family list. */
  fontStack?: 'system' | 'rounded' | (string & {});
}

const RADIUS: Record<string, string> = { none: '0px', small: '6px', medium: '12px', large: '20px' };
const FONTS: Record<string, string> = {
  system:
    'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans Devanagari", sans-serif',
  rounded:
    'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Quicksand, "Noto Sans Devanagari", system-ui, sans-serif',
};

function shared(options: ThemeOptions) {
  return {
    '--replyo-radius': RADIUS[options.radius ?? 'medium'] ?? options.radius ?? RADIUS.medium!,
    '--replyo-font': FONTS[options.fontStack ?? 'system'] ?? options.fontStack ?? FONTS.system!,
  };
}

export function lightTheme(options: ThemeOptions = {}): Theme {
  return {
    vars: {
      '--replyo-accent': options.accentColor ?? '#4f46e5',
      '--replyo-accent-foreground': options.accentColorForeground ?? '#ffffff',
      '--replyo-background': '#ffffff',
      '--replyo-surface': '#f4f4f5',
      '--replyo-text': '#18181b',
      '--replyo-muted': '#5f5f6b',
      '--replyo-border': '#e4e4e7',
      '--replyo-danger': '#b91c1c',
      '--replyo-shadow': '0 16px 48px rgba(15, 15, 30, 0.18)',
      ...shared(options),
    },
  };
}

export function darkTheme(options: ThemeOptions = {}): Theme {
  return {
    vars: {
      '--replyo-accent': options.accentColor ?? '#818cf8',
      '--replyo-accent-foreground': options.accentColorForeground ?? '#0b0b12',
      '--replyo-background': '#17171c',
      '--replyo-surface': '#26262e',
      '--replyo-text': '#f4f4f5',
      '--replyo-muted': '#a1a1aa',
      '--replyo-border': '#34343d',
      '--replyo-danger': '#f87171',
      '--replyo-shadow': '0 16px 48px rgba(0, 0, 0, 0.5)',
      ...shared(options),
    },
  };
}

/** Light or dark, following the device's setting (prefers-color-scheme). */
export function autoTheme(options: { light?: Theme; dark?: Theme } & ThemeOptions = {}): Theme {
  const { light, dark, ...rest } = options;
  return { vars: (light ?? lightTheme(rest)).vars, darkVars: (dark ?? darkTheme(rest)).vars };
}

/** A CSS value can't break out of its declaration: no `;`, braces or tags. */
const safe = (value: string) => value.replace(/[;{}<>]/g, '');
/** Nor can a variable's name. */
const safeName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '');

const declarations = (vars: ThemeVars) =>
  Object.entries(vars)
    .map(([name, value]) => `${safeName(name)}:${safe(value)}`)
    .join(';');

/**
 * autoTheme()'s stylesheet, scoped to one kit element's class: the light variables, then the
 * dark ones when the device prefers dark. Both live here because inline variables would always
 * win over the media query. Empty for a single-mode theme, which goes inline (themeStyle).
 */
export function themeCss(themeClass: string, theme: Theme): string {
  if (!theme.darkVars) return '';
  return (
    `.${themeClass}{${declarations(theme.vars)}}` +
    `@media (prefers-color-scheme: dark){.${themeClass}{${declarations(theme.darkVars)}}}`
  );
}

/** A single-mode theme as an inline style object. */
export function themeStyle(theme: Theme): Record<string, string> {
  return Object.fromEntries(Object.entries(theme.vars).map(([k, v]) => [k, safe(v)]));
}
