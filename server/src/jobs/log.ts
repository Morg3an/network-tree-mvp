/** Minimal JSON-lines logger for the worker (the gateway uses Fastify's pino). */
const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
type Level = (typeof LEVELS)[number];

export interface Log {
  debug(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export function createLogger(level: Level | "silent", name = "worker"): Log {
  const min = level === "silent" ? Number.POSITIVE_INFINITY : LEVELS.indexOf(level);
  const emit = (lvl: Level) => (obj: Record<string, unknown>, msg: string) => {
    if (LEVELS.indexOf(lvl) < min) return;
    const line = JSON.stringify({ level: lvl, time: new Date().toISOString(), name, msg, ...obj });
    (lvl === "warn" || lvl === "error" || lvl === "fatal" ? process.stderr : process.stdout).write(`${line}\n`);
  };
  return { debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error") };
}
