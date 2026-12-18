'use strict';

const crypto = require('node:crypto');
const { createLruTtlCache } = require('./lruCache');

const DANGEROUS_NOSQL_OPERATORS = [
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$ne',
  '$in',
  '$nin',
  '$or',
  '$and',
  '$not',
  '$nor',
  '$where',
  '$regex',
  '$expr',
  '$exists',
  '$function',
  '$accumulator',
  '$jsonSchema',
];

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function detectOperatorsInKey(key) {
  const lower = String(key || '').toLowerCase();
  const hits = [];
  for (const op of DANGEROUS_NOSQL_OPERATORS) {
    if (lower === op || lower.includes(`[${op}]`) || lower.startsWith(`${op}.`)) {
      hits.push(op);
    }
  }
  return hits;
}

function inspectAndSanitizeNoSql(value, state = { operators: new Set(), strippedKeys: [] }, depth = 0) {
  if (depth > 32) return value;

  if (Array.isArray(value)) {
    return value.map((item) => inspectAndSanitizeNoSql(item, state, depth + 1));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const clean = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      state.strippedKeys.push(key);
      continue;
    }

    const isDollarKey = key.startsWith('$');
    const isDotKey = key.includes('.');
    const hasBracketOperator = /\[\s*\$[^\]]+\s*\]/.test(key);

    if (isDollarKey || isDotKey || hasBracketOperator) {
      state.strippedKeys.push(key);
      for (const op of detectOperatorsInKey(key)) {
        state.operators.add(op);
      }
      if (isDollarKey && state.operators.size === 0) {
        state.operators.add(key.toLowerCase());
      }
      continue;
    }

    clean[key] = inspectAndSanitizeNoSql(value[key], state, depth + 1);
  }
  return clean;
}

/**
 * Đệ quy loại bỏ khóa bắt đầu bằng '$' hoặc chứa '.' khỏi object/array (bảo toàn mảng và chuỗi).
 */
function sanitizeObjectNoSql(obj) {
  return inspectAndSanitizeNoSql(obj);
}

/**
 * Middleware Express loại bỏ khóa NoSQL injection từ req.body, req.query và req.params.
 * Tương thích Express 5 (nơi req.query là getter chỉ đọc trên IncomingMessage.prototype).
 */
function sanitizeNoSqlPayload() {
  return function noSqlSanitizerMiddleware(req, res, next) {
    const state = {
      operators: new Set(),
      strippedKeys: [],
    };

    if (req.body && typeof req.body === 'object') {
      req.body = inspectAndSanitizeNoSql(req.body, state);
    }

    if (req.query && typeof req.query === 'object') {
      const sanitizedQuery = inspectAndSanitizeNoSql(req.query, state);
      try {
        // Express 5 định nghĩa req.query là getter chỉ đọc; defineProperty ghi đè an toàn trên instance req
        Object.defineProperty(req, 'query', {
          value: sanitizedQuery,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } catch {
        // Fallback nếu runtime khóa configurable
      }
    }

    if (req.params && typeof req.params === 'object') {
      const sanitizedParams = inspectAndSanitizeNoSql(req.params, state);
      try {
        Object.defineProperty(req, 'params', {
          value: sanitizedParams,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } catch {
        for (const k of Object.keys(req.params)) {
          if (!(k in sanitizedParams)) delete req.params[k];
        }
      }
    }

    const detectedOperators = Array.from(state.operators);
    req.noSqlSanitization = {
      detected: state.strippedKeys.length > 0 || detectedOperators.length > 0,
      operators: detectedOperators,
      strippedKeys: state.strippedKeys,
    };
    if (res?.locals) {
      res.locals.noSqlOperatorsDetected = detectedOperators;
    }

    return next();
  };
}

/**
 * Làm sạch XSS trên văn bản nhập của học sinh/tư vấn viên:
 * - Gỡ <script>, <iframe>, <object>, <embed>, <svg>, <style>, inline on*=, URI javascript:/vbscript:/data:text/html
 * - Bảo toàn nguyên vẹn tiếng Việt có dấu, dấu ngoặc kép/đơn, ký tự '&', '<3' và xuống dòng không double-encode.
 */
function sanitizeXssText(rawText) {
  if (rawText === null || rawText === undefined) return '';
  let text = String(rawText);
  if (!text) return '';

  // Lặp tối đa 5 vòng để chặn kỹ thuật lồng thẻ kiểu <scr<script>ipt>
  for (let pass = 0; pass < 5; pass += 1) {
    const prev = text;

    // 1. Gỡ các thẻ thực thi hoặc nhúng nguy hiểm (cả đóng đủ lẫn chưa đóng)
    text = text
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*$/gi, '')
      .replace(/<\/script\s*>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
      .replace(/<\/?iframe\b[^>]*\/?>/gi, '')
      .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, '')
      .replace(/<\/?object\b[^>]*\/?>/gi, '')
      .replace(/<embed\b[^>]*\/?>/gi, '')
      .replace(/<\/embed\s*>/gi, '')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, '')
      .replace(/<\/?svg\b[^>]*\/?>/gi, '');

    // 2. Gỡ inline event handler on*= và URI nguy hiểm trong thuộc tính thẻ HTML
    text = text.replace(/<([a-zA-Z][^\s/>]*)([^>]*)(>|$)/g, (_full, tagName, attrs, closeBracket) => {
      if (!attrs) return `<${tagName}${closeBracket}`;
      let cleanedAttrs = attrs
        .replace(/(?:^|[\s/]+)on[a-z]{1,24}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
        .replace(
          /((?:href|src|action|formaction|data|poster|xlink:href)\s*=\s*)(?:"\s*(?:(?:java|vb)[\s\x00-\x1f]*script\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))[^"]*"|'\s*(?:(?:java|vb)[\s\x00-\x1f]*script\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))[^']*'|[^\s>]*?(?:(?:java|vb)[\s\x00-\x1f]*script\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))[^\s>]*)/gi,
          '$1""'
        )
        .replace(/\s{2,}/g, ' ')
        .trimEnd();

      if (cleanedAttrs && !/^\s/.test(cleanedAttrs)) {
        cleanedAttrs = ` ${cleanedAttrs}`;
      }
      return `<${tagName}${cleanedAttrs}${closeBracket}`;
    });

    // 3. Gỡ URI javascript:, vbscript:, data:text/html ở mọi vị trí còn lại
    text = text
      .replace(/(?:java|vb)[\s\x00-\x1f]*script\s*:/gi, '')
      .replace(/data\s*:\s*text\/html(?:\s*;[^,\s"'>]*)?\s*,?/gi, '')
      .replace(/data\s*:\s*image\/svg\+xml(?:\s*;[^,\s"'>]*)?\s*,?/gi, '');

    if (text === prev) break;
  }

  return text;
}

function stripVietnameseAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

const EMERGENCY_DISTRESS_PATTERNS = [
  'cuu em',
  'cuu voi',
  'cuu minh',
  'cuu',
  'giup em',
  'giup voi',
  'tu tu',
  'tu hai',
  'tu sat',
  'muon chet',
  'chet mat',
  'rach tay',
  'nhay lau',
  'bi danh',
  'doa giet',
  'tong tien',
  'khan cap',
  'sos',
  'help',
];

function isEmergencyDistress(text) {
  const lower = stripVietnameseAccents(String(text || '').normalize('NFKC').toLowerCase())
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!lower) return false;
  return EMERGENCY_DISTRESS_PATTERNS.some((phrase) => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(lower);
  });
}

const KEYBOARD_MASH_SEQUENCES = [
  'asdfg',
  'sdfgh',
  'dfghj',
  'fghjk',
  'ghjkl',
  'lkjhg',
  'kjhgf',
  'jhgfd',
  'hgfds',
  'gfdsa',
  'qwert',
  'werty',
  'ertyu',
  'rtyui',
  'tyuio',
  'yuiop',
  'poiuyt',
  'oiuyt',
  'iuytre',
  'uytrew',
  'ytrewq',
  'zxcvb',
  'xcvbn',
  'cvbnm',
  'mnbvc',
  'nbvcx',
  'bvcxz',
  'jklmn',
  'klmnb',
  'qazwsx',
  'wsxedc',
  'edcrfv',
  'rfvtgb',
  'tgbyhn',
  'yhnujm',
];

const SHORT_ABBREVIATION_ALLOWLIST = new Set([
  'thpt',
  'thcs',
  'tphcm',
  'gdcd',
  'gvcn',
  'cntt',
  'cccd',
  'cmnd',
  'bhyt',
  'cskh',
  'mxh',
  'sgk',
  'bgh',
  'ptth',
  'sdt',
  'clb',
  'btxh',
  'trc',
  'ntn',
  'dc',
  'ko',
  'kh',
  'ng',
  'bt',
  'nt',
  'ib',
  'fb',
  'zl',
  'yt',
  'ig',
  'tt',
  'vs',
  'mn',
  'mk',
  'bn',
  'ad',
  'sp',
  'hs',
  'gv',
  'ph',
  'ok',
  'sos',
  'rip',
  'wtf',
  'omg',
  'lol',
  'idk',
  'smh',
  'tbh',
  'btw',
  'brb',
]);

const SCAM_PHRASES = [
  'nha cai',
  'tai xiu',
  'nap rut',
  'free robux',
  'kiem tien online',
  'viec nhe luong cao',
  'no hu',
  'lo de',
  'ca do bong da',
  'tang kim cuong mien phi',
  'nhan qua mien phi',
];

const LAUGH_REPEAT_UNIT_RE = /^(?:ha|hi|he|ka|kk)+$/i;

/**
 * Bộ lọc Spam / Ký tự rác / Link lừa đảo cục bộ (0 Token AI).
 * Không chặn học sinh đang khủng hoảng khẩn cấp ('cứu em', 'tự tử', ...).
 */
function detectSpamOrGibberish(text, { hasImage = false, allowShortReply = false } = {}) {
  const trimmed = String(text || '').normalize('NFKC').trim();

  if (hasImage && trimmed.length === 0) {
    return { blocked: false };
  }

  // 1. Lặp ký tự liên tiếp >= 6 lần (trừ khoảng trắng)
  if (/([^\s])\1{5,}/u.test(trimmed)) {
    return {
      blocked: true,
      code: 'REPEATED_CHARS_SPAM',
      error: 'Nội dung chứa ký tự lặp lại bất thường. Vui lòng mô tả rõ sự việc bạn đang gặp phải.',
    };
  }

  // 2. Link quảng cáo / lừa đảo / cờ bạc
  const lowerAccent = trimmed.toLowerCase();
  const lowerAscii = stripVietnameseAccents(lowerAccent);
  const hasSuspiciousUrl =
    /(?:https?:\/\/|www\.|bit\.ly\/|t\.me\/|tinyurl\.com\/|is\.gd\/|cutt\.ly\/|goo\.gl\/)/i.test(
      trimmed
    ) || /\b[a-z0-9-]{2,}\.(?:xyz|top|click|win|vip|club|bet|icu|buzz|loan)\b/i.test(lowerAscii);

  const hasScamPhrase = SCAM_PHRASES.some((phrase) => lowerAscii.includes(phrase));

  if (hasSuspiciousUrl || hasScamPhrase) {
    return {
      blocked: true,
      code: 'SCAM_LINK_SPAM',
      error:
        'Hệ thống phát hiện đường dẫn lạ hoặc nội dung quảng cáo không phù hợp. Vui lòng chỉ mô tả tình huống bằng chữ hoặc tải ảnh chụp màn hình.',
    };
  }

  // 3. Đếm ký tự chữ/số có nghĩa
  const letterCount = (trimmed.match(/\p{L}/gu) || []).length;
  const letterDigitCount = (trimmed.match(/[\p{L}\p{N}]/gu) || []).length;
  const nonSpaceCount = trimmed.replace(/\s+/g, '').length;

  if (allowShortReply) {
    if (letterDigitCount === 0) {
      return {
        blocked: true,
        code: 'NO_MEANINGFUL_TEXT',
        error: 'Vui lòng nhập nội dung bằng chữ rõ ràng để trợ lý có thể hỗ trợ bạn.',
      };
    }
  } else if (
    letterDigitCount === 0 ||
    (letterCount === 0 && !isEmergencyDistress(trimmed)) ||
    (letterDigitCount < 3 && (nonSpaceCount >= 8 || nonSpaceCount > letterDigitCount))
  ) {
    return {
      blocked: true,
      code: 'NO_MEANINGFUL_TEXT',
      error: 'Nội dung chưa có chữ rõ ràng (chỉ gồm biểu tượng hoặc ký tự đặc biệt). Vui lòng mô tả bằng lời nhé.',
    };
  }

  // 4. Quá ngắn khi không có ảnh và không phải câu trả lời ngắn trong chat
  if (!hasImage && !allowShortReply && trimmed.length < 8 && !isEmergencyDistress(trimmed)) {
    return {
      blocked: true,
      code: 'TOO_SHORT_SPAM',
      error: 'Nội dung hơi ngắn — bạn vui lòng nhập ít nhất 8 ký tự hoặc đính kèm ảnh chụp màn hình nhé.',
    };
  }

  // 5. Phát hiện gõ bừa bàn phím / lặp âm tiết vô nghĩa / cụm phụ âm rác
  const asciiWords = trimmed.match(/[A-Za-z]+/g) || [];
  const wordsCount = trimmed.split(/\s+/).filter(Boolean).length;

  // Kiểm tra lặp âm tiết ngắn: /(..{1,3})\1{3,}/i
  const syllableRepeatMatch = trimmed.match(/(..{1,3})\1{3,}/i);
  if (syllableRepeatMatch) {
    const unit = syllableRepeatMatch[1].trim();
    const isJustLaughInLongSentence = LAUGH_REPEAT_UNIT_RE.test(unit) && wordsCount >= 5;
    if (unit.length >= 2 && !isJustLaughInLongSentence) {
      return {
        blocked: true,
        code: 'GIBBERISH_SPAM',
        error: 'Nội dung có vẻ không rõ nghĩa hoặc bị lặp ký tự. Bạn hãy mô tả tự nhiên bằng tiếng Việt nhé.',
      };
    }
  }

  // Chuỗi bàn phím & cụm phụ âm rác không dấu (chỉ áp dụng cho token ASCII thuần, không chứa dấu tiếng Việt)
  const rawTokens = trimmed.split(/\s+/).filter(Boolean);
  let pureAsciiAlphaTokens = 0;
  let zeroVowelGarbageTokens = 0;

  for (const rawToken of rawTokens) {
    // Bỏ qua token có ký tự tiếng Việt có dấu
    if (/[^\x00-\x7F]/.test(rawToken)) continue;
    const alphaOnly = rawToken.replace(/[^a-zA-Z]/g, '').toLowerCase();
    if (alphaOnly.length < 4) continue;
    pureAsciiAlphaTokens += 1;

    if (KEYBOARD_MASH_SEQUENCES.some((seq) => alphaOnly.includes(seq))) {
      return {
        blocked: true,
        code: 'GIBBERISH_SPAM',
        error: 'Nội dung có dấu hiệu gõ phím ngẫu nhiên. Vui lòng nhập mô tả rõ ràng để được hỗ trợ chính xác.',
      };
    }

    if (/^([a-z]{2,4})\1{2,}$/.test(alphaOnly) && !LAUGH_REPEAT_UNIT_RE.test(alphaOnly)) {
      return {
        blocked: true,
        code: 'GIBBERISH_SPAM',
        error: 'Nội dung có dấu hiệu lặp chuỗi vô nghĩa. Vui lòng mô tả tình huống cụ thể nhé.',
      };
    }

    const hasVowelWithY = /[aeiouy]/.test(alphaOnly);
    const hasCoreVowel = /[aeiou]/.test(alphaOnly);
    const vowelCount = (alphaOnly.match(/[aeiouy]/g) || []).length;
    const consonantClusters = alphaOnly.match(/[bcdfghjklmnpqrstvwxz]+/g) || [];
    const maxConsonantRun = consonantClusters.reduce((max, c) => Math.max(max, c.length), 0);

    if (alphaOnly.length >= 7) {
      if (!hasVowelWithY) {
        return {
          blocked: true,
          code: 'GIBBERISH_SPAM',
          error: 'Nội dung chứa chuỗi ký tự không rõ nghĩa. Bạn hãy viết rõ sự việc bằng tiếng Việt nhé.',
        };
      }
      if (alphaOnly.length >= 8 && !hasCoreVowel) {
        return {
          blocked: true,
          code: 'GIBBERISH_SPAM',
          error: 'Nội dung chứa chuỗi ký tự không rõ nghĩa. Bạn hãy viết rõ sự việc bằng tiếng Việt nhé.',
        };
      }
      if (maxConsonantRun >= 7 || (maxConsonantRun >= 6 && vowelCount / alphaOnly.length < 0.25)) {
        return {
          blocked: true,
          code: 'GIBBERISH_SPAM',
          error: 'Nội dung chứa chuỗi ký tự gõ ngẫu nhiên. Bạn hãy viết rõ sự việc để hệ thống hỗ trợ nhé.',
        };
      }
    }

    if (!hasVowelWithY && !SHORT_ABBREVIATION_ALLOWLIST.has(alphaOnly) && alphaOnly.length >= 5) {
      zeroVowelGarbageTokens += 1;
    }
  }

  if (
    pureAsciiAlphaTokens >= 1 &&
    zeroVowelGarbageTokens > 0 &&
    zeroVowelGarbageTokens >= pureAsciiAlphaTokens &&
    asciiWords.join('').length >= 6 &&
    rawTokens.every((t) => !/[^\x00-\x7F]/.test(t))
  ) {
    return {
      blocked: true,
      code: 'GIBBERISH_SPAM',
      error: 'Nội dung có vẻ không rõ nghĩa. Bạn vui lòng mô tả bằng tiếng Việt để SafeSchool AI hiểu đúng nhé.',
    };
  }

  return { blocked: false };
}

// ==================== SIMHASH 64-BIT + JACCARD CỤC BỘ ====================

function normalizeForDedup(rawText) {
  return String(rawText || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeForDedup(normalizedText) {
  if (!normalizedText) return [];
  const words = normalizedText.split(' ').filter(Boolean);
  const tokens = [...words];
  for (let i = 0; i < words.length - 1; i += 1) {
    tokens.push(`${words[i]}_${words[i + 1]}`);
  }
  return tokens;
}

function computeTokenHash64(token) {
  const buf = crypto.createHash('sha256').update(token).digest();
  return buf.readBigUInt64BE(0);
}

function computeSimhash64BigInt(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return 0n;
  const weights = new Int32Array(64);
  for (const token of tokens) {
    const h = computeTokenHash64(token);
    for (let bit = 0; bit < 64; bit += 1) {
      if ((h >> BigInt(bit)) & 1n) {
        weights[bit] += 1;
      } else {
        weights[bit] -= 1;
      }
    }
  }
  let fp = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    if (weights[bit] > 0) {
      fp |= 1n << BigInt(bit);
    }
  }
  return fp;
}

function hammingDistance64(a, b) {
  let diff = a ^ b;
  let dist = 0;
  while (diff > 0n) {
    diff &= diff - 1n;
    dist += 1;
  }
  return dist;
}

function jaccardSimilarityTokens(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function extractClientIp(req) {
  const xff = req?.headers?.['x-forwarded-for'];
  const forwarded = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
  return String(req?.ip || forwarded || req?.socket?.remoteAddress || 'unknown').trim();
}

/**
 * Tạo lớp bảo vệ cục bộ tại RAM:
 * - Rate limiter cửa sổ trượt băm IP bằng HMAC-SHA256 + CSPRNG salt xoay vòng mỗi 60 phút (không lưu IP)
 * - Bẫy Honeypot chống bot tự động
 * - Lọc spam/rác cục bộ
 * - Chống gửi trùng lặp liên tiếp bằng SimHash 64-bit + Jaccard trên LRU TTL cache (120 giây)
 */
function createLocalGuardMiddleware(options = {}) {
  const windowMs =
    options.windowMs !== undefined
      ? Math.max(1000, Number(options.windowMs))
      : Math.max(1000, Number(process.env.GUARD_WINDOW_MS) || 10 * 60 * 1000);

  const reportMax =
    options.reportMax !== undefined
      ? Math.max(1, Number(options.reportMax))
      : Math.max(1, Number(process.env.GUARD_REPORT_MAX_REQ) || 25);

  const chatMax =
    options.chatMax !== undefined
      ? Math.max(1, Number(options.chatMax))
      : Math.max(1, Number(process.env.GUARD_CHAT_MAX_REQ) || 40);

  const messageMax =
    options.messageMax !== undefined
      ? Math.max(1, Number(options.messageMax))
      : Math.max(1, Number(process.env.GUARD_MESSAGE_MAX_REQ || process.env.GUARD_CHAT_MAX_REQ) || 40);

  const analyzeMax =
    options.analyzeMax !== undefined
      ? Math.max(1, Number(options.analyzeMax))
      : Math.max(1, Number(process.env.GUARD_CHAT_MAX_REQ) || 40);

  const dedupWindowMs =
    options.dedupWindowMs !== undefined
      ? Math.max(1000, Number(options.dedupWindowMs))
      : 120 * 1000;

  const saltRotationMs =
    options.saltRotationMs !== undefined
      ? Math.max(1000, Number(options.saltRotationMs))
      : 60 * 60 * 1000;

  let ephemeralSalt = crypto.randomBytes(32);
  const saltTimer = setInterval(() => {
    ephemeralSalt = crypto.randomBytes(32);
  }, saltRotationMs);
  if (typeof saltTimer.unref === 'function') {
    saltTimer.unref();
  }

  const rateCache = createLruTtlCache({
    maxEntries: options.maxRateEntries || 2000,
    ttlMs: windowMs,
  });

  const dedupCache = createLruTtlCache({
    maxEntries: options.maxDedupEntries || 2000,
    ttlMs: dedupWindowMs,
  });

  const securityStats = {
    blockedSpam: 0,
    blockedGibberish: 0,
    blockedPromptInjection: 0,
    blockedImageGate: 0,
    blockedBruteForce: 0,
    blockedTotal: 0,
    startedAt: new Date().toISOString(),
  };

  const CATEGORY_ALIASES = {
    blockedSpam: 'blockedSpam',
    spam: 'blockedSpam',
    blockedGibberish: 'blockedGibberish',
    gibberish: 'blockedGibberish',
    blockedPromptInjection: 'blockedPromptInjection',
    prompt_injection: 'blockedPromptInjection',
    injection: 'blockedPromptInjection',
    blockedImageGate: 'blockedImageGate',
    image_gate: 'blockedImageGate',
    image: 'blockedImageGate',
    blockedBruteForce: 'blockedBruteForce',
    brute_force: 'blockedBruteForce',
    rate_limit: 'blockedBruteForce',
    ratelimit: 'blockedBruteForce',
  };

  function recordBlocked(category, count = 1) {
    const inc = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 1;
    const key = CATEGORY_ALIASES[String(category || '').trim()];
    if (key && Object.prototype.hasOwnProperty.call(securityStats, key)) {
      securityStats[key] += inc;
    }
    securityStats.blockedTotal += inc;
  }

  function getStats() {
    return {
      ...securityStats,
      rateCacheSize: rateCache.size(),
      dedupCacheSize: dedupCache.size(),
    };
  }

  function hashSender(req) {
    const rawIp = extractClientIp(req);
    return crypto.createHmac('sha256', ephemeralSalt).update(rawIp).digest('hex');
  }

  function getLimitForKind(kind) {
    if (kind === 'report') return reportMax;
    if (kind === 'chat') return chatMax;
    if (kind === 'message') return messageMax;
    if (kind === 'analyze') return analyzeMax;
    return chatMax;
  }

  function checkRateLimitOnly(req, kind = 'chat') {
    const senderHash = hashSender(req);
    const limit = getLimitForKind(kind);
    const bucketKey = `${kind}:${senderHash}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = rateCache.get(bucketKey) || [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= limit) {
      const oldestTs = active[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
      rateCache.set(bucketKey, active, windowMs);
      recordBlocked('blockedBruteForce');
      return {
        allowed: false,
        status: 429,
        code: 'RATE_LIMITED',
        retryAfterSeconds,
        error: 'Bạn đang gửi yêu cầu quá nhanh. Vui lòng chờ giây lát rồi thử lại nhé.',
      };
    }

    active.push(now);
    rateCache.set(bucketKey, active, windowMs);
    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      senderHash,
    };
  }

  function checkTextDeduplication({ senderHash, kind, text, studentNote }) {
    const normText = normalizeForDedup(text);
    const normNote = studentNote !== undefined ? normalizeForDedup(studentNote) : undefined;
    const minLen = kind === 'report' ? 6 : 6;
    if (normText.length < minLen) {
      return { allowed: true };
    }

    const tokens = tokenizeForDedup(normText);
    const simhash = computeSimhash64BigInt(tokens);
    const textSha = crypto.createHash('sha256').update(normText).digest('hex');
    const hasDistress = isEmergencyDistress(`${text || ''} ${studentNote || ''}`);

    const now = Date.now();
    const cutoff = now - dedupWindowMs;
    const senderKey = `${kind}:${senderHash}`;
    const entries = (dedupCache.get(senderKey) || []).filter((item) => item.lastSeen > cutoff);

    let matchedCluster = null;
    for (const entry of entries) {
      // Giữ tách biệt báo cáo khác studentNote hoặc khác trạng thái khủng hoảng khẩn cấp
      if (normNote !== undefined && entry.normNote !== undefined && entry.normNote !== normNote) {
        continue;
      }
      if (entry.hasDistress !== hasDistress) {
        continue;
      }

      const exact = entry.textSha === textSha;
      const jaccard = exact ? 1 : jaccardSimilarityTokens(tokens, entry.tokens);
      const canUseSimhash = Math.min(tokens.length, entry.tokens.length) >= 4;
      const simDist = exact ? 0 : canUseSimhash ? hammingDistance64(simhash, entry.simhash) : Infinity;

      if (exact || simDist <= 3 || jaccard >= 0.88) {
        matchedCluster = entry;
        break;
      }
    }

    const isReportLike = kind === 'report' || kind === 'analyze';
    const threshold = isReportLike ? 4 : 2;

    if (matchedCluster) {
      const validTimestamps = matchedCluster.timestamps.filter((ts) => ts > cutoff);
      validTimestamps.push(now);
      matchedCluster.timestamps = validTimestamps;
      matchedCluster.lastSeen = now;

      if (validTimestamps.length >= threshold) {
        dedupCache.set(senderKey, entries, dedupWindowMs);
        recordBlocked('blockedSpam');
        if (isReportLike) {
          return {
            allowed: false,
            status: 429,
            code: 'SPAM_FLOOD_BLOCKED',
            error:
              'Bạn đã gửi quá nhiều báo cáo giống nhau liên tiếp. Nếu đã gửi thành công, vui lòng dùng Token ID để tra cứu.',
          };
        }
        return {
          allowed: false,
          status: 429,
          code: 'DUPLICATE_SPAM',
          error:
            'Bạn vừa gửi nội dung tương tự liên tiếp. Vui lòng chờ giây lát hoặc chia sẻ thêm chi tiết mới.',
        };
      }
      dedupCache.set(senderKey, entries, dedupWindowMs);
      return { allowed: true };
    }

    entries.push({
      textSha,
      normNote,
      hasDistress,
      tokens,
      simhash,
      timestamps: [now],
      lastSeen: now,
    });

    if (entries.length > 30) {
      entries.shift();
    }
    dedupCache.set(senderKey, entries, dedupWindowMs);
    return { allowed: true };
  }

  function mapSpamCodeToStatCategory(code) {
    if (code === 'GIBBERISH_SPAM' || code === 'REPEATED_CHARS_SPAM' || code === 'NO_MEANINGFUL_TEXT') {
      return 'blockedGibberish';
    }
    return 'blockedSpam';
  }

  function evaluate({
    req,
    kind = 'chat',
    text = '',
    studentNote,
    hasImage = false,
    hpValue = '',
    allowShortReply = false,
  } = {}) {
    // 1. Honeypot check
    if (hpValue !== undefined && hpValue !== null && String(hpValue).trim() !== '') {
      recordBlocked('blockedSpam');
      return {
        allowed: false,
        status: 400,
        code: 'BOT_DETECTED',
        error: 'Yêu cầu không hợp lệ.',
      };
    }

    // 2. Ephemeral IP Rate Limiter
    const rateRes = checkRateLimitOnly(req, kind);
    if (!rateRes.allowed) {
      return rateRes;
    }

    // 3. Spam / Gibberish / Scam check
    const rawText = String(text || '');
    const rawNote = studentNote !== undefined ? String(studentNote || '') : '';
    const primaryText = rawText.trim() ? rawText : rawNote;

    if (primaryText.trim() || !hasImage) {
      const spamRes = detectSpamOrGibberish(primaryText, { hasImage, allowShortReply });
      if (spamRes.blocked) {
        recordBlocked(mapSpamCodeToStatCategory(spamRes.code));
        return {
          allowed: false,
          status: 400,
          code: spamRes.code,
          error: spamRes.error,
        };
      }
    }

    if (rawText.trim() && rawNote.trim()) {
      const noteSpamRes = detectSpamOrGibberish(rawNote, { hasImage: true, allowShortReply: true });
      if (noteSpamRes.blocked) {
        recordBlocked(mapSpamCodeToStatCategory(noteSpamRes.code));
        return {
          allowed: false,
          status: 400,
          code: noteSpamRes.code,
          error: noteSpamRes.error,
        };
      }
    }

    // 4. Local Text Deduplication (chỉ chạy khi có nội dung văn bản đáng kể)
    const dedupText =
      kind === 'report' && rawText.trim()
        ? rawText
        : [rawText.trim(), rawNote.trim()].filter(Boolean).join('\n');

    if (dedupText.trim()) {
      const dedupRes = checkTextDeduplication({
        senderHash: rateRes.senderHash,
        kind,
        text: dedupText,
        studentNote: kind === 'report' ? rawNote : undefined,
      });
      if (!dedupRes.allowed) {
        return dedupRes;
      }
    }

    return {
      allowed: true,
      remaining: rateRes.remaining,
    };
  }

  function destroy() {
    clearInterval(saltTimer);
    rateCache.destroy();
    dedupCache.destroy();
  }

  return {
    evaluate,
    checkRateLimitOnly,
    hashSender,
    recordBlocked,
    getStats,
    destroy,
  };
}

/**
 * Bộ giới hạn tần suất tra cứu Token / PIN ẩn danh (Salted Ephemeral Hash + xoay salt 60 phút trên RAM, 0 IP lưu DB).
 */
function createLookupRateLimiter({
  maxAttempts = 5,
  windowMs = 15 * 60 * 1000,
  lockMs = 15 * 60 * 1000,
  saltRotationMs = 60 * 60 * 1000,
} = {}) {
  const safeMax = Math.max(1, Number(maxAttempts) || 5);
  const safeWindowMs = Math.max(1000, Number(windowMs) || 15 * 60 * 1000);
  const safeLockMs = Math.max(1000, Number(lockMs) || 15 * 60 * 1000);
  const safeSaltRotMs = Math.max(1000, Number(saltRotationMs) || 60 * 60 * 1000);

  let ephemeralSalt = crypto.randomBytes(32);
  const saltTimer = setInterval(() => {
    ephemeralSalt = crypto.randomBytes(32);
  }, safeSaltRotMs);
  if (typeof saltTimer.unref === 'function') {
    saltTimer.unref();
  }

  const bucketCache = createLruTtlCache({
    maxEntries: 5000,
    ttlMs: Math.max(safeWindowMs, safeLockMs),
  });

  function hashIp(req) {
    const rawIp = extractClientIp(req);
    return crypto.createHmac('sha256', ephemeralSalt).update(rawIp).digest('hex');
  }

  function checkLimit(req) {
    const key = hashIp(req);
    const now = Date.now();
    const entry = bucketCache.get(key);
    if (!entry) {
      return { allowed: true, remaining: safeMax };
    }
    if (entry.lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    if (now - entry.firstAttemptAt > safeWindowMs) {
      bucketCache.delete(key);
      return { allowed: true, remaining: safeMax };
    }
    if (entry.failures >= safeMax) {
      entry.lockedUntil = now + safeLockMs;
      bucketCache.set(key, entry, Math.max(safeWindowMs, safeLockMs));
      const retryAfterSeconds = Math.max(1, Math.ceil(safeLockMs / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    return { allowed: true, remaining: Math.max(0, safeMax - entry.failures) };
  }

  function recordFailure(req) {
    const key = hashIp(req);
    const now = Date.now();
    let entry = bucketCache.get(key);
    if (!entry || now - entry.firstAttemptAt > safeWindowMs) {
      entry = { failures: 0, firstAttemptAt: now, lockedUntil: 0 };
    }
    entry.failures += 1;
    if (entry.failures >= safeMax) {
      entry.lockedUntil = now + safeLockMs;
    }
    bucketCache.set(key, entry, Math.max(safeWindowMs, safeLockMs));
    const locked = entry.lockedUntil > now;
    return {
      failures: entry.failures,
      locked,
      retryAfterSeconds: locked ? Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)) : 0,
    };
  }

  function resetLimit(req) {
    bucketCache.delete(hashIp(req));
  }

  function destroy() {
    clearInterval(saltTimer);
    bucketCache.destroy();
  }

  return {
    checkLimit,
    recordFailure,
    resetLimit,
    destroy,
  };
}

module.exports = {
  sanitizeObjectNoSql,
  sanitizeNoSqlPayload,
  sanitizeXssText,
  detectSpamOrGibberish,
  isEmergencyDistress,
  createLocalGuardMiddleware,
  createLookupRateLimiter,
};
