// server/services/daraja.js
const axios = require("axios");
const crypto = require("crypto");

const SANDBOX_BASE = "https://sandbox.safaricom.co.ke";
const PRODUCTION_BASE = "https://api.safaricom.co.ke";

function baseUrlFor(environment) {
  return environment === "production" ? PRODUCTION_BASE : SANDBOX_BASE;
}

// ---------------------------------------------------------------------------
// OAuth token cache
// ---------------------------------------------------------------------------

const tokenCache = new Map();

function tokenCacheKey(organizationId, environment, consumerKey) {
  const k = crypto
    .createHash("sha256")
    .update(String(consumerKey || ""))
    .digest("hex")
    .slice(0, 12);
  return `${String(organizationId)}:${environment}:${k}`;
}

async function getAccessToken({ organizationId, environment, consumerKey, consumerSecret }) {
  const key = tokenCacheKey(organizationId, environment, consumerKey);   // ← 3 args now
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 30_000) {
    return cached.token;
  }

  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
  const url = `${baseUrlFor(environment)}/oauth/v1/generate?grant_type=client_credentials`;

  let res;
  try {
    res = await axios.get(url, {
      headers: { Authorization: `Basic ${auth}` },
      timeout: 15_000,
    });
  } catch (err) {
    console.error("[daraja:oauth] full error", {
      status: err?.response?.status,
      statusText: err?.response?.statusText,
      body: err?.response?.data,
    });
    throw new Error(
      `daraja OAuth failed [${err?.response?.status || "no-status"}]: ${
        typeof err?.response?.data === "object"
          ? JSON.stringify(err.response.data)
          : err?.response?.data || err.message
      }`,
    );
  }

  const token = res.data?.access_token;
  const expiresIn = Number(res.data?.expires_in) || 3599;

  if (!token) {
    throw new Error("Daraja: no access_token in OAuth response");
  }

  tokenCache.set(key, { token, expiresAt: Date.now() + expiresIn * 1000 });
  return token;
}

function invalidateToken(organizationId, environment, consumerKey) {
  // 3 args now — matches getAccessToken.
  tokenCache.delete(tokenCacheKey(organizationId, environment, consumerKey));
}

// ---------------------------------------------------------------------------
// STK password + timestamp
// ---------------------------------------------------------------------------

function generateStkPassword(shortcode, passkey, timestamp) {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

function generateTimestamp(date = new Date()) {
  const eat = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    String(eat.getUTCFullYear()) +
    pad(eat.getUTCMonth() + 1) +
    pad(eat.getUTCDate()) +
    pad(eat.getUTCHours()) +
    pad(eat.getUTCMinutes()) +
    pad(eat.getUTCSeconds())
  );
}

// ---------------------------------------------------------------------------
// Phone normalization
// ---------------------------------------------------------------------------

function normalizePhone(input) {
  if (!input) return null;
  let s = String(input).replace(/[^\d+]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  if (s.startsWith("00")) s = s.slice(2);
  if (s.startsWith("0")) s = "254" + s.slice(1);
  if (s.startsWith("7") || s.startsWith("1")) s = "254" + s;
  if (!/^254\d{9}$/.test(s)) return null;
  return s;
}

// ---------------------------------------------------------------------------
// STK Push
// ---------------------------------------------------------------------------

async function initiateStkPush({
  organizationId,
  environment,
  consumerKey,
  consumerSecret,
  shortcode,
  passkey,
  phone,
  amount,
  accountReference,
  transactionDesc,
  callbackUrl,
  transactionType,       // ← CORRECT param (was `initiateStkPush`, which was a typo)
}) {
  if (!organizationId) throw new Error("daraja: organizationId required");
  if (!consumerKey || !consumerSecret) throw new Error("daraja: missing consumer credentials");
  if (!shortcode || !passkey) throw new Error("daraja: missing shortcode or passkey");
  if (!callbackUrl || !callbackUrl.startsWith("https://")) {
    throw new Error("daraja: callbackUrl must be https");
  }

  const msisdn = normalizePhone(phone);
  if (!msisdn) throw new Error(`daraja: invalid phone number "${phone}"`);

  const amountInt = Math.round(Number(amount));
  if (!Number.isFinite(amountInt) || amountInt <= 0) {
    throw new Error("daraja: amount must be a positive integer");
  }

  const timestamp = generateTimestamp();
  const password = generateStkPassword(shortcode, passkey, timestamp);

  const token = await getAccessToken({
    organizationId, environment, consumerKey, consumerSecret,
  });

  const url = `${baseUrlFor(environment)}/mpesa/stkpush/v1/processrequest`;

  const resolvedTransactionType = transactionType || "CustomerPayBillOnline";

  const body = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: resolvedTransactionType,
    Amount: amountInt,
    PartyA: msisdn,
    PartyB: shortcode,
    PhoneNumber: msisdn,
    CallBackURL: callbackUrl,
    AccountReference: String(accountReference || "Order").slice(0, 12),
    TransactionDesc: String(transactionDesc || "Payment").slice(0, 13),
  };

  console.log("[daraja:stk] sending", {
    url,
    environment,
    BusinessShortCode: shortcode,
    TransactionType: resolvedTransactionType,
    Amount: amountInt,
    PartyA: msisdn,
    PartyB: shortcode,
    CallBackURL: callbackUrl,
    AccountReference: body.AccountReference,
    TransactionDesc: body.TransactionDesc,
    // Password omitted intentionally — it's derived from the passkey
  });

  let res;
  try {
    res = await axios.post(url, body, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 30_000,
    });
  } catch (err) {
    if (err?.response?.status === 401) {
      invalidateToken(organizationId, environment, consumerKey);
    }

    const safaricomBody = err?.response?.data;
    const safaricomCode = safaricomBody?.errorCode;
    const safaricomMessage =
      safaricomBody?.errorMessage ||
      safaricomBody?.ResponseDescription ||
      null;

    console.error("[daraja:stk] FAILED", {
      status: err?.response?.status,
      statusText: err?.response?.statusText,
      safaricomCode,
      safaricomMessage,
      safaricomBody,
      sentTransactionType: resolvedTransactionType,
      sentShortcode: shortcode,
      sentEnvironment: environment,
    });

    const wrapped = new Error(
      `daraja STK push failed [${err?.response?.status || "no-status"}` +
        `${safaricomCode ? ` / ${safaricomCode}` : ""}]: ` +
        `${safaricomMessage || (typeof safaricomBody === "object" ? JSON.stringify(safaricomBody) : safaricomBody) || err.message}`,
    );
    wrapped.raw = safaricomBody;
    wrapped.status = err?.response?.status;
    wrapped.code = safaricomCode;
    throw wrapped;
  }

  const data = res.data || {};

  return {
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    responseCode: data.ResponseCode,
    responseDescription: data.ResponseDescription,
    customerMessage: data.CustomerMessage,
    raw: data,
  };
}

// ---------------------------------------------------------------------------
// Callback parsing
// ---------------------------------------------------------------------------

function parseStkCallback(body) {
  const cb = body?.Body?.stkCallback;
  if (!cb) return { ok: false, error: "Missing Body.stkCallback" };

  const resultCode = Number(cb.ResultCode);
  const items = Array.isArray(cb.CallbackMetadata?.Item) ? cb.CallbackMetadata.Item : [];

  const meta = {};
  for (const item of items) {
    if (item?.Name) meta[item.Name] = item.Value;
  }

  return {
    ok: resultCode === 0,
    resultCode,
    resultDesc: cb.ResultDesc || "",
    merchantRequestId: cb.MerchantRequestID,
    checkoutRequestId: cb.CheckoutRequestID,
    amount: meta.Amount,
    mpesaReceiptNumber: meta.MpesaReceiptNumber,
    transactionDate: meta.TransactionDate,
    phoneNumber: meta.PhoneNumber,
    raw: body,
  };
}

module.exports = {
  getAccessToken,
  initiateStkPush,
  parseStkCallback,
  normalizePhone,
  generateStkPassword,
  generateTimestamp,
};