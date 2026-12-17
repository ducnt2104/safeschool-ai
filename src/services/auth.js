'use strict';

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const AUTH_COOKIE_NAME = 'safeschool_token';
const JWT_EXPIRES_IN = '12h';
const JWT_EXPIRES_SECONDS = 12 * 60 * 60;
const BCRYPT_ROUNDS = 10;

function resolveJwtSecret(explicitSecret) {
  const configured = String(explicitSecret || process.env.JWT_SECRET || '').trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  if (configured) {
    return crypto.createHash('sha256').update(configured).digest('hex');
  }
  // Fallback ngẫu nhiên mỗi lần khởi động nếu dev chưa đặt JWT_SECRET
  return crypto.randomBytes(32).toString('hex');
}

async function hashPassword(plainPassword) {
  return bcrypt.hash(String(plainPassword), BCRYPT_ROUNDS);
}

async function verifyPassword(plainPassword, passwordHash) {
  if (!plainPassword || !passwordHash) return false;
  return bcrypt.compare(String(plainPassword), String(passwordHash));
}

function signAuthToken(user, jwtSecret) {
  return jwt.sign(
    {
      sub: String(user.id || user._id),
      username: user.username,
      role: user.role,
      fullName: user.fullName,
    },
    jwtSecret,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function verifyAuthToken(token, jwtSecret) {
  if (!token || typeof token !== 'string') return null;
  try {
    return jwt.verify(token, jwtSecret);
  } catch {
    return null;
  }
}

function extractAuthToken(req) {
  const authHeader = String(req.get('authorization') || '');
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch && bearerMatch[1].trim()) {
    return bearerMatch[1].trim();
  }
  if (req.cookies && typeof req.cookies[AUTH_COOKIE_NAME] === 'string' && req.cookies[AUTH_COOKIE_NAME]) {
    return req.cookies[AUTH_COOKIE_NAME];
  }
  return null;
}

function isSecureRequest(req) {
  const forwardedProto = String(req?.get?.('x-forwarded-proto') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return Boolean(req?.secure) || forwardedProto === 'https';
}

function setAuthCookie(res, token, req) {
  const isHttps = isSecureRequest(req);

  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    maxAge: JWT_EXPIRES_SECONDS * 1000,
    path: '/',
  });
}

function clearAuthCookie(res, req) {
  const isHttps = isSecureRequest(req);

  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    path: '/',
  });
}

/**
 * Chống Brute-Force đăng nhập hoàn toàn trên RAM (không ghi IP vào DB).
 */
function createLoginRateLimiter(options = {}) {
  const maxAttempts = Number(options.maxAttempts || 5);
  const maxIpAttempts = Number(options.maxIpAttempts || Math.max(25, maxAttempts * 5));
  const windowMs = Number(options.windowMs || 15 * 60 * 1000);
  const lockMs = Number(options.lockMs || 15 * 60 * 1000);
  const salt = crypto.randomBytes(16).toString('hex');
  const buckets = new Map();

  function hashIp(req) {
    const rawSource = String(req.ip || req.socket?.remoteAddress || 'local');
    return crypto
      .createHmac('sha256', salt)
      .update(rawSource)
      .digest('hex')
      .slice(0, 16);
  }

  function makeBucketKey(req, username) {
    const hashedSource = hashIp(req);
    const normalizedUser = String(username || '').trim().toLowerCase();
    return `${hashedSource}:${normalizedUser}`;
  }

  function makeIpBucketKey(req) {
    return `ip:${hashIp(req)}`;
  }

  function cleanupExpired(now) {
    if (buckets.size < 200) return;
    for (const [key, entry] of buckets.entries()) {
      if (entry.lockedUntil <= now && now - entry.firstAttemptAt > windowMs) {
        buckets.delete(key);
      }
    }
  }

  function checkBucket(key, limit) {
    const now = Date.now();
    const entry = buckets.get(key);
    if (!entry) return { allowed: true, remaining: limit };

    if (entry.lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    if (now - entry.firstAttemptAt > windowMs) {
      buckets.delete(key);
      return { allowed: true, remaining: limit };
    }

    return { allowed: true, remaining: Math.max(0, limit - entry.failures) };
  }

  function checkLimit(req, username) {
    const now = Date.now();
    cleanupExpired(now);
    const ipCheck = checkBucket(makeIpBucketKey(req), maxIpAttempts);
    if (!ipCheck.allowed) return ipCheck;
    return checkBucket(makeBucketKey(req, username), maxAttempts);
  }

  function incrementBucket(key, limit) {
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || now - entry.firstAttemptAt > windowMs) {
      entry = { failures: 0, firstAttemptAt: now, lockedUntil: 0 };
    }
    entry.failures += 1;
    if (entry.failures >= limit) {
      entry.lockedUntil = now + lockMs;
    }
    buckets.set(key, entry);
    return entry;
  }

  function recordFailure(req, username) {
    incrementBucket(makeIpBucketKey(req), maxIpAttempts);
    return incrementBucket(makeBucketKey(req, username), maxAttempts);
  }

  function resetLimit(req, username) {
    buckets.delete(makeBucketKey(req, username));
  }

  return {
    checkLimit,
    recordFailure,
    resetLimit,
  };
}

function createAuthMiddleware(db, jwtSecret) {
  async function requireAuth(req, res, next) {
    const token = extractAuthToken(req);
    if (!token) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Phiên đăng nhập chưa được xác thực hoặc đã hết hạn.',
      });
    }

    const decoded = verifyAuthToken(token, jwtSecret);
    if (!decoded || !decoded.sub) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Token xác thực không hợp lệ hoặc đã hết hạn.',
      });
    }

    try {
      const user = await db.getUserById(decoded.sub);
      if (!user) {
        return res.status(401).json({
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'Tài khoản không còn tồn tại trong hệ thống.',
        });
      }
      if (!user.isActive) {
        return res.status(403).json({
          ok: false,
          code: 'ACCOUNT_LOCKED',
          error: 'Tài khoản của bạn đã bị khóa bởi Tổ trưởng Tổ tư vấn.',
        });
      }
      req.user = user;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  function requireRole(...allowedRoles) {
    const roleSet = new Set(allowedRoles);
    return (req, res, next) => {
      if (!req.user || !roleSet.has(req.user.role)) {
        return res.status(403).json({
          ok: false,
          code: 'FORBIDDEN',
          error: 'Bạn không có quyền truy cập chức năng quản trị này.',
        });
      }
      return next();
    };
  }

  return {
    requireAuth,
    requireRole,
  };
}

module.exports = {
  AUTH_COOKIE_NAME,
  JWT_EXPIRES_SECONDS,
  resolveJwtSecret,
  hashPassword,
  verifyPassword,
  signAuthToken,
  verifyAuthToken,
  extractAuthToken,
  setAuthCookie,
  clearAuthCookie,
  createLoginRateLimiter,
  createAuthMiddleware,
};
