'use strict';

const logger = require('../utils/logger');

const SENSITIVE_KEYS = /password|token|secret|authorization|otp|pin|cvv/i;

/**
 * Redacts sensitive fields and truncates large payloads before logging.
 */
function sanitizeBody(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 3) return '[Truncated]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map((item) => sanitizeBody(item, depth + 1));
    if (value.length > 10) items.push(`... (${value.length - 10} more items)`);
    return items;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.test(key) ? '[REDACTED]' : sanitizeBody(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 300) {
    return `${value.slice(0, 300)}... [truncated ${value.length - 300} chars]`;
  }
  return value;
}

/**
 * Logs every incoming API call and its final response/error status to the console.
 */
function requestLogger(req, res, next) {
  const start = Date.now();
  const method = req.method;
  const url = req.originalUrl;

  logger.info(`--> ${method} ${url}`, { ip: req.ip });

  const originalJson = res.json.bind(res);
  res.json = function (body) {
    if (res.statusCode >= 400 && body !== undefined) {
      res.locals._errorBody = body;
    }
    return originalJson(body);
  };

  res.on('finish', () => {
    const durationMs = Date.now() - start;
    const statusCode = res.statusCode;
    const meta = {};

    if (req.user) {
      meta.user = req.user.email || req.user.id;
      if (req.user.roleName) meta.role = req.user.roleName;
    }

    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      meta.body = sanitizeBody(req.body);
    }

    if (statusCode >= 400) {
      if (!res.locals._errorLogged && res.locals._errorBody !== undefined) {
        meta.response = res.locals._errorBody;
      }
      logger.error(`<-- ${method} ${url} ${statusCode} (${durationMs}ms)`, meta);
    } else {
      logger.info(`<-- ${method} ${url} ${statusCode} (${durationMs}ms)`, Object.keys(meta).length ? meta : undefined);
    }
  });

  next();
}

module.exports = { requestLogger };
