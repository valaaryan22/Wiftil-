'use strict';

// Simple structured logger (console-based, production-ready format)
// Replace with winston/pino in production if needed

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const COLORS = {
  error: '\x1b[31m',   // red
  warn:  '\x1b[33m',   // yellow
  info:  '\x1b[36m',   // cyan
  debug: '\x1b[35m',   // magenta
  reset: '\x1b[0m',
};

const ENV = process.env.NODE_ENV || 'development';
const LOG_LEVEL = ENV === 'production' ? 'info' : 'debug';

function serializeValue(value, seen = new WeakSet()) {
  if (value instanceof Error) {
    const serialized = {
      name: value.name,
      message: value.message,
      ...(value.statusCode !== undefined ? { statusCode: value.statusCode } : {}),
      ...(value.code !== undefined ? { code: value.code } : {}),
      ...(value.original?.code ? { dbCode: value.original.code } : {}),
      ...(value.original?.sqlMessage ? { sqlMessage: value.original.sqlMessage } : {}),
      ...(value.parent?.sqlMessage && !value.original?.sqlMessage ? { sqlMessage: value.parent.sqlMessage } : {}),
      ...(value.cause ? { cause: serializeValue(value.cause, seen) } : {}),
      stack: value.stack,
    };
    for (const key of Object.keys(value)) {
      if (!(key in serialized)) {
        serialized[key] = serializeValue(value[key], seen);
      }
    }
    return serialized;
  }

  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => serializeValue(item, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = serializeValue(v, seen);
    }
    return out;
  }

  return value;
}

function formatMeta(meta) {
  if (meta === undefined || meta === null) return '';
  if (typeof meta === 'string') return ` ${meta}`;

  const serialized = serializeValue(meta);
  let stack = null;

  if (serialized && typeof serialized === 'object' && !Array.isArray(serialized)) {
    if (typeof serialized.stack === 'string') {
      stack = serialized.stack;
      delete serialized.stack;
    } else if (serialized.error && typeof serialized.error === 'object' && typeof serialized.error.stack === 'string') {
      stack = serialized.error.stack;
      delete serialized.error.stack;
    }
  }

  const hasKeys = typeof serialized !== 'object' || Array.isArray(serialized) || Object.keys(serialized).length > 0;
  const jsonPart = hasKeys ? ` ${JSON.stringify(serialized)}` : '';
  const stackPart = stack ? `\n${stack}` : '';
  return `${jsonPart}${stackPart}`;
}

function formatMessage(level, message, meta) {
  const ts = new Date().toISOString();
  const color = COLORS[level];
  const reset = COLORS.reset;
  const prefix = `${color}[${level.toUpperCase()}]${reset} ${ts}`;
  const msg = message instanceof Error
    ? `${message.name}: ${message.message}`
    : (typeof message === 'object' ? JSON.stringify(serializeValue(message)) : message);
  const metaStr = formatMeta(meta);
  const msgStack = message instanceof Error && message.stack && !metaStr.includes(message.stack)
    ? `\n${message.stack}`
    : '';
  return `${prefix} — ${msg}${metaStr}${msgStack}`;
}

function log(level, message, meta) {
  if (LEVELS[level] <= LEVELS[LOG_LEVEL]) {
    const output = formatMessage(level, message, meta);
    if (level === 'error') {
      console.error(output);
    } else {
      console.log(output);
    }
  }
}

const logger = {
  error: (msg, meta) => log('error', msg, meta),
  warn:  (msg, meta) => log('warn',  msg, meta),
  info:  (msg, meta) => log('info',  msg, meta),
  debug: (msg, meta) => log('debug', msg, meta),
};

module.exports = logger;
