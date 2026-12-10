/**
 * Loggers. The gateway's own log lines never carry message text, full phone numbers, the API key
 * or the webhook secret (they are written that way, and pino redacts the obvious fields as a
 * second line of defence).
 *
 * Baileys is third-party code that logs JIDs (phone numbers) and, at verbose levels, message
 * content and key material. It gets an adapter that: has its own level (WA_BAILEYS_LOG_LEVEL,
 * at most `info`), masks phone-like digit runs in every string, replaces content/credential
 * fields and binary data with `[redacted]`, and reduces errors to their type and masked message.
 */
import pino, { type DestinationStream, type Logger } from 'pino';

import type { BaileysLogLevel, LogLevel } from './config.js';
import { redactDigits } from './phone.js';

const REDACT_PATHS = [
  'authorization',
  'headers.authorization',
  'req.headers.authorization',
  'apiKey',
  'secret',
  'text',
  'body',
];

export function createLogger(level: LogLevel, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: 'kampusping-wa-gateway' },
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  };
  return destination ? pino(options, destination) : pino(options);
}

/** The logger shape Baileys expects (its `ILogger`), declared here without importing Baileys. */
export interface LibraryLogger {
  level: string;
  child(bindings: Record<string, unknown>): LibraryLogger;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const LEVEL_VALUES: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
};

/** Fields that can hold message content, contact names, key material or raw protocol nodes. */
const REDACTED_KEYS = new Set([
  'message',
  'messages',
  'conversation',
  'text',
  'caption',
  'content',
  'body',
  'node',
  'pushName',
  'notify',
  'verifiedName',
  'name',
  'creds',
  'keys',
  'auth',
  'privKey',
  'pubKey',
]);
const MAX_DEPTH = 4;

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactDigits(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) {
    return { type: value.name, message: redactDigits(value.message).slice(0, 200) };
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return '[redacted]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value))
    return value.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = REDACTED_KEYS.has(key) ? '[redacted]' : sanitizeForLog(item, depth + 1);
    }
    return result;
  }
  return '[unloggable]';
}

export function createBaileysLogger(
  base: Logger,
  level: BaileysLogLevel,
  bindings: Record<string, unknown> = {},
): LibraryLogger {
  const threshold = LEVEL_VALUES[level] ?? LEVEL_VALUES.warn!;
  const safeBindings = sanitizeForLog(bindings) as Record<string, unknown>;

  const emit =
    (method: 'trace' | 'debug' | 'info' | 'warn' | 'error') =>
    (obj: unknown, msg?: string): void => {
      if (LEVEL_VALUES[method]! < threshold) return;
      let fields: Record<string, unknown>;
      let message = msg;
      if (typeof obj === 'string') {
        message = obj;
        fields = {};
      } else if (obj instanceof Error) {
        fields = { err: sanitizeForLog(obj) };
      } else if (typeof obj === 'object' && obj !== null) {
        fields = sanitizeForLog(obj) as Record<string, unknown>;
      } else {
        fields = { value: sanitizeForLog(obj) };
      }
      base[method]({ lib: 'baileys', ...safeBindings, ...fields }, redactDigits(message ?? ''));
    };

  return {
    level,
    child: (more) => createBaileysLogger(base, level, { ...bindings, ...more }),
    trace: emit('trace'),
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
  };
}

/**
 * A failed send's error, safe to log: its message without the given secrets (the outgoing text)
 * or quoted parts, phone-like digit runs masked, cut to 200 characters and, for a Baileys Boom error, its `data` (usually the server's error node: tag and
 * attrs such as code/text) through `sanitizeForLog`, which drops node content.
 */
export function describeError(
  error: unknown,
  secrets: readonly string[] = [],
): { message?: string; data?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  const detail: { message?: string; data?: unknown } = {};
  const { message, data } = error as { message?: unknown; data?: unknown };
  if (typeof message === 'string' && message !== '') {
    let safe = message;
    // A library message may quote the outgoing text: drop it and anything in quotes.
    for (const secret of secrets) if (secret !== '') safe = safe.split(secret).join('[redacted]');
    safe = safe.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '[redacted]');
    detail.message = redactDigits(safe).slice(0, 200);
  }
  if (data !== undefined && data !== null) detail.data = describeErrorData(data);
  return detail;
}

/** A WhatsApp error node (`{tag, attrs: {code, text}}`) keeps its code and text; else sanitize. */
function describeErrorData(data: unknown): unknown {
  const node = data as { tag?: unknown; attrs?: { code?: unknown; text?: unknown } };
  const attrs =
    typeof node === 'object' && node.attrs && typeof node.attrs === 'object'
      ? node.attrs
      : undefined;
  if (
    typeof node.tag === 'string' &&
    attrs &&
    (typeof attrs.code === 'string' || typeof attrs.text === 'string')
  ) {
    const short = (value: unknown) =>
      typeof value === 'string' ? redactDigits(value).slice(0, 80) : undefined;
    return { tag: node.tag, code: short(attrs.code), text: short(attrs.text) };
  }
  return sanitizeForLog(data);
}

/** The console methods libsignal writes to. */
export interface ConsoleLike {
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * Lines libsignal prints with `console.*`. Several pass the whole session record as the second
 * argument, private keys included, so the line is never printed; only its masked first string
 * goes to the gateway logger at debug level.
 */
const LIBSIGNAL_PREFIXES = [
  'Closing session',
  'Opening session',
  'Removing old closed session',
  'Migrating session',
  'Session already closed',
  'Session already open',
  'Closing open session',
  'Closing stale open session',
  'Session error:',
  'Failed to decrypt message with any known session',
  'Decrypted message with closed session',
  'V1 session storage migration error',
  'Unhandled bucket type',
  'WARNING: Expected pubkey',
];

/** Route libsignal's console output to `logger`; returns a function that restores the console. */
export function muteLibsignalConsole(logger: Logger, target: ConsoleLike = console): () => void {
  const methods = ['log', 'info', 'warn', 'error'] as const;
  const originals = methods.map((method) => target[method]);
  for (const [index, method] of methods.entries()) {
    const original = originals[index]!;
    target[method] = (...args: unknown[]) => {
      const first = args[0];
      if (typeof first === 'string' && LIBSIGNAL_PREFIXES.some((p) => first.startsWith(p))) {
        // The first string can embed an error message (e.g. "Session error:Error: Bad MAC").
        logger.debug({ lib: 'libsignal' }, redactDigits(first.split('\n')[0]!).slice(0, 120));
        return;
      }
      original.apply(target, args);
    };
  }
  return () => {
    for (const [index, method] of methods.entries()) target[method] = originals[index]!;
  };
}
