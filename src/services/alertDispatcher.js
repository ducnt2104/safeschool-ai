'use strict';

let nodemailer = null;
try {
  nodemailer = require('nodemailer');
} catch {
  nodemailer = null;
}

function formatAlertTimestamp(dateInput) {
  const dt = dateInput ? new Date(dateInput) : new Date();
  const safeDate = Number.isNaN(dt.getTime()) ? new Date() : dt;
  const pad = (n) => String(n).padStart(2, '0');
  const vnMs = safeDate.getTime() + 7 * 3600 * 1000;
  const vn = new Date(vnMs);
  return `${pad(vn.getUTCDate())}/${pad(vn.getUTCMonth() + 1)}/${vn.getUTCFullYear()} ${pad(
    vn.getUTCHours()
  )}:${pad(vn.getUTCMinutes())}:${pad(vn.getUTCSeconds())} (GMT+7)`;
}

function buildZeroLeakLevel3AlertText({ caseCode, createdAt, appUrl }) {
  const cleanCase = String(caseCode || '').trim().toUpperCase();
  const cleanUrl = String(appUrl || 'http://localhost:3000').trim().replace(/\/+$/, '');
  const timeStr = formatAlertTimestamp(createdAt);
  return `🚨 [KHẨN CẤP - MỨC 3] SafeSchool AI vừa tiếp nhận hồ sơ mới: ${cleanCase} lúc ${timeStr}. Vui lòng đăng nhập Dashboard Tổ tư vấn để can thiệp ngay: ${cleanUrl}/admin`;
}

function waitDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithRetry(fn, retries = 2, delays = [250, 750]) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const waitMs = delays[attempt] ?? 500;
        if (waitMs > 0) await waitDelay(waitMs);
      }
    }
  }
  throw lastErr;
}

function createAlertDispatcher(options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const retryDelays = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [250, 750];

  function resolveConfig() {
    const appUrl = String(
      options.appUrl ?? process.env.APP_URL ?? 'http://localhost:3000'
    )
      .trim()
      .replace(/\/+$/, '');

    const telegramBotToken = String(
      options.telegramBotToken ?? process.env.TELEGRAM_BOT_TOKEN ?? ''
    ).trim();
    const rawChatIds = String(options.telegramChatId ?? process.env.TELEGRAM_CHAT_ID ?? '').trim();
    const telegramChatIds = rawChatIds
      ? rawChatIds
          .split(/[;,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const resendApiKey = String(options.resendApiKey ?? process.env.RESEND_API_KEY ?? '').trim();
    const smtpHost = String(options.smtpHost ?? process.env.SMTP_HOST ?? '').trim();
    const smtpPort = Number(options.smtpPort ?? process.env.SMTP_PORT ?? 587);
    const smtpUser = String(options.smtpUser ?? process.env.SMTP_USER ?? '').trim();
    const smtpPass = String(options.smtpPass ?? process.env.SMTP_PASS ?? '').trim();
    const smtpSecureRaw = options.smtpSecure ?? process.env.SMTP_SECURE;
    const smtpSecure =
      smtpSecureRaw !== undefined ? String(smtpSecureRaw).toLowerCase() === 'true' : smtpPort === 465;

    const emailFrom = String(
      options.alertEmailFrom ??
        process.env.ALERT_EMAIL_FROM ??
        smtpUser ??
        'alerts@safeschool.local'
    ).trim();
    const rawEmailTo = String(options.alertEmailTo ?? process.env.ALERT_EMAIL_TO ?? '').trim();
    const emailToList = rawEmailTo
      ? rawEmailTo
          .split(/[;,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    return {
      appUrl,
      telegramBotToken,
      telegramChatIds,
      resendApiKey,
      smtpHost,
      smtpPort,
      smtpUser,
      smtpPass,
      smtpSecure,
      emailFrom,
      emailToList,
    };
  }

  let cachedSmtpTransport = null;
  function getSmtpTransport(cfg) {
    if (options.sendMailFn) {
      return { sendMail: options.sendMailFn };
    }
    if (!nodemailer || !cfg.smtpHost) return null;
    if (!cachedSmtpTransport) {
      cachedSmtpTransport = nodemailer.createTransport({
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        auth: cfg.smtpUser ? { user: cfg.smtpUser, pass: cfg.smtpPass } : undefined,
        connectionTimeout: 5000,
        greetingTimeout: 5000,
        socketTimeout: 6000,
      });
    }
    return cachedSmtpTransport;
  }

  async function sendTelegramAlert(cfg, alertText) {
    if (!cfg.telegramBotToken || cfg.telegramChatIds.length === 0 || typeof fetchImpl !== 'function') {
      return { sent: false, skipped: true };
    }

    const endpoint = `https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`;
    const results = [];
    for (const chatId of cfg.telegramChatIds) {
      await runWithRetry(
        async () => {
          const res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              text: alertText,
              disable_web_page_preview: true,
            }),
            signal: AbortSignal.timeout(5000),
          });
          if (!res || !res.ok) {
            const status = res ? res.status : 0;
            throw new Error(`Telegram API trả lỗi HTTP ${status}`);
          }
        },
        2,
        retryDelays
      );
      results.push({ chatId, ok: true });
    }
    return { sent: true, targets: results.length };
  }

  async function sendEmailAlert(cfg, { caseCode, alertText }) {
    if (cfg.emailToList.length === 0) {
      return { sent: false, skipped: true };
    }

    const subject = `[KHẨN CẤP - MỨC 3] Hồ sơ SafeSchool AI ${caseCode}`;

    if (cfg.resendApiKey && typeof fetchImpl === 'function') {
      await runWithRetry(
        async () => {
          const res = await fetchImpl('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${cfg.resendApiKey}`,
            },
            body: JSON.stringify({
              from: cfg.emailFrom,
              to: cfg.emailToList,
              subject,
              text: alertText,
            }),
            signal: AbortSignal.timeout(5000),
          });
          if (!res || !res.ok) {
            throw new Error(`Resend API trả lỗi HTTP ${res ? res.status : 0}`);
          }
        },
        2,
        retryDelays
      );
      return { sent: true, provider: 'resend' };
    }

    const transport = getSmtpTransport(cfg);
    if (!transport) {
      return { sent: false, skipped: true };
    }

    await runWithRetry(
      async () => {
        await transport.sendMail({
          from: cfg.emailFrom,
          to: cfg.emailToList.join(', '),
          subject,
          text: alertText,
        });
      },
      2,
      retryDelays
    );
    return { sent: true, provider: 'smtp' };
  }

  /**
   * Bắn cảnh báo Mức 3 đa kênh (KHÔNG BAO GIỜ chứa nội dung thô, OCR hay ảnh học sinh).
   */
  async function dispatchLevel3Alert({ caseCode, createdAt = new Date() } = {}) {
    const cleanCase = String(caseCode || '').trim().toUpperCase();
    if (!cleanCase) return { skipped: true, reason: 'MISSING_CASE_CODE' };

    const cfg = resolveConfig();
    const alertText = buildZeroLeakLevel3AlertText({
      caseCode: cleanCase,
      createdAt,
      appUrl: cfg.appUrl,
    });

    const outcome = {
      caseCode: cleanCase,
      message: alertText,
      telegram: { sent: false, skipped: true },
      email: { sent: false, skipped: true },
    };

    try {
      outcome.telegram = await sendTelegramAlert(cfg, alertText);
    } catch (err) {
      outcome.telegram = { sent: false, error: err.message };
    }

    try {
      outcome.email = await sendEmailAlert(cfg, { caseCode: cleanCase, alertText });
    } catch (err) {
      outcome.email = { sent: false, error: err.message };
    }

    return outcome;
  }

  return {
    dispatchLevel3Alert,
    isConfigured() {
      const cfg = resolveConfig();
      const hasTg = Boolean(cfg.telegramBotToken && cfg.telegramChatIds.length > 0);
      const hasEmail = Boolean(
        cfg.emailToList.length > 0 && (cfg.resendApiKey || cfg.smtpHost || options.sendMailFn)
      );
      return { telegram: hasTg, email: hasEmail };
    },
  };
}

module.exports = {
  buildZeroLeakLevel3AlertText,
  createAlertDispatcher,
};
