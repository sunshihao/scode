export type Colors = {
  enabled: boolean;
  wrap: (code: string, text: string) => string;
  bold: (text: string) => string;
  dim: (text: string) => string;
  red: (text: string) => string;
  green: (text: string) => string;
  yellow: (text: string) => string;
  cyan: (text: string) => string;
  magenta: (text: string) => string;
};

export function createColors(enabled: boolean): Colors {
  const wrap = (code: string, text: string): string =>
    enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    enabled,
    wrap,
    bold: (t) => wrap("1", t),
    dim: (t) => wrap("2", t),
    red: (t) => wrap("31", t),
    green: (t) => wrap("32", t),
    yellow: (t) => wrap("33", t),
    cyan: (t) => wrap("36", t),
    magenta: (t) => wrap("35", t),
  };
}

export function stdoutSupportsColor(): boolean {
  return Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
}

export function stderrSupportsColor(): boolean {
  return Boolean(process.stderr.isTTY) && process.env.NO_COLOR === undefined;
}
