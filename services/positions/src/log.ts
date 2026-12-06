/** One JSON line per event. Never pass secrets or key material in `fields`. */
export type LogFields = Record<string, unknown>;
export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

function emit(level: string, service: string, msg: string, fields?: LogFields): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, service, msg, ...fields }, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v,
  );
  (level === "error" ? process.stderr : process.stdout).write(line + "\n");
}

export function createLogger(service = "positions"): Logger {
  return {
    info: (m, f) => emit("info", service, m, f),
    warn: (m, f) => emit("warn", service, m, f),
    error: (m, f) => emit("error", service, m, f),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
