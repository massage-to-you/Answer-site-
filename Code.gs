const PROJECT_ID = "answer-site";
const FIREBASE_API_KEY = "AIzaSyBwyyYafXD8fAJqyFdT8G7eXXmk_zBCKmE";
const SMS_COLLECTION = "projectSmsInbox";
const REQUEST_COLLECTION = "depositWithdrawRequests";
const USERS_COLLECTION = "users";
const SETTINGS_DOCUMENT = "siteSettings/walletGateway";
const API_ROOT = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID + "/databases/(default)/documents";

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function secretToken_() {
  return PropertiesService.getScriptProperties().getProperty("SECRET_TOKEN") || "";
}

function firestoreHeaders_() {
  return { Authorization: "Bearer " + ScriptApp.getOAuthToken() };
}

function firestoreFetch_(url, options) {
  const opts = Object.assign({
    muteHttpExceptions: true,
    headers: firestoreHeaders_()
  }, options || {});
  opts.headers = Object.assign({}, firestoreHeaders_(), (options && options.headers) || {});
  return UrlFetchApp.fetch(url, opts);
}

function logError_(label, error) {
  const detail = String(error && error.stack || error && error.message || error || "Unknown error");
  console.error(label + ": " + detail);
  Logger.log(label + ": " + detail);
}

function firestoreError_(label, response) {
  const code = response.getResponseCode();
  const body = response.getContentText() || "";
  const detail = label + " failed; HTTP " + code + "; " + body.slice(0, 1200);
  console.error(detail);
  Logger.log(detail);
  const err = new Error(label + " failed (HTTP " + code + ")");
  err.httpStatus = code;
  err.stage = label;
  try {
    const parsed = JSON.parse(body || "{}");
    err.apiMessage = String(parsed.error && parsed.error.message || "").slice(0, 500);
    err.apiStatus = String(parsed.error && parsed.error.status || "").slice(0, 80);
  } catch (ignore) {
    err.apiMessage = body.slice(0, 500);
  }
  throw err;
}

function collectionUrl_(name) {
  return API_ROOT + "/" + encodeURIComponent(name);
}

function getAllDocuments_(collectionName) {
  let token = "";
  const docs = [];
  do {
    let url = collectionUrl_(collectionName) + "?pageSize=1000";
    if (token) url += "&pageToken=" + encodeURIComponent(token);
    const response = firestoreFetch_(url, { method: "get" });
    if (response.getResponseCode() !== 200) firestoreError_("Firestore collection read " + collectionName, response);
    const result = JSON.parse(response.getContentText() || "{}");
    (result.documents || []).forEach(function(doc) { docs.push(doc); });
    token = result.nextPageToken || "";
  } while (token);
  return docs;
}

function fieldValue_(fields, key) {
  const field = (fields || {})[key];
  if (!field) return "";
  if (field.stringValue !== undefined) return field.stringValue;
  if (field.integerValue !== undefined) return Number(field.integerValue);
  if (field.doubleValue !== undefined) return Number(field.doubleValue);
  if (field.booleanValue !== undefined) return Boolean(field.booleanValue);
  if (field.timestampValue !== undefined) return field.timestampValue;
  return "";
}

function normalizeNumber_(value) {
  const digits = String(value == null ? "" : value).replace(/\D/g, "");
  return digits.length > 11 ? digits.slice(-11) : digits;
}

function validBangladeshMobile_(value) {
  return /^01[3-9]\d{8}$/.test(normalizeNumber_(value));
}

function amountInPaisa_(value) {
  const text = String(value == null ? "" : value).replace(/,/g, "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return -1;
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount <= 0) return -1;
  return Math.round(amount * 100);
}

function normalizeTrx_(value) {
  return String(value == null ? "" : value).trim().toUpperCase().replace(/\s+/g, "");
}

function validTrx_(value) {
  return /^[A-Z0-9]{6,32}$/.test(normalizeTrx_(value));
}

function parseBkashSms_(message) {
  const text = String(message || "");
  const amountMatch = text.match(/You have received\s+Tk\s*([\d,]+(?:\.\d{1,2})?)/i);
  const senderMatch = text.match(/\bfrom\s+(\+?\d[\d\s-]{8,})/i);
  const trxMatch = text.match(/\bTrxID\s*[: ]\s*([A-Z0-9]+)/i);
  if (!amountMatch || !senderMatch || !trxMatch) return null;
  const sender = normalizeNumber_(senderMatch[1]);
  const amount = amountInPaisa_(amountMatch[1]);
  const trxId = normalizeTrx_(trxMatch[1]);
  if (!validBangladeshMobile_(sender) || amount <= 0 || !validTrx_(trxId)) return null;
  return { method: "bkash", sender: sender, amountPaisa: amount, trxId: trxId };
}

function parseNagadSms_(message) {
  const text = String(message || "");
  let amountMatch = text.match(/\bAmount\s*:\s*(?:Tk\.?\s*)?([\d,]+(?:\.\d{1,2})?)/i);
  let senderMatch = text.match(/\bSender\s*:\s*(\+?\d[\d\s-]{8,})/i);
  let trxMatch = text.match(/\b(?:TxnID|TrxID|Transaction\s*ID)\s*:\s*([A-Z0-9]+)/i);
  if (!amountMatch) amountMatch = text.match(/\bTk\.?\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!senderMatch) senderMatch = text.match(/\bfrom\s+(\+?\d[\d\s-]{8,})/i);
  if (!trxMatch) trxMatch = text.match(/\b(?:TxnID|TrxID)\s+([A-Z0-9]+)/i);
  if (!amountMatch || !senderMatch || !trxMatch) return null;
  const sender = normalizeNumber_(senderMatch[1]);
  const amount = amountInPaisa_(amountMatch[1]);
  const trxId = normalizeTrx_(trxMatch[1]);
  if (!validBangladeshMobile_(sender) || amount <= 0 || !validTrx_(trxId)) return null;
  return { method: "nagad", sender: sender, amountPaisa: amount, trxId: trxId };
}

function parsePaymentSms_(message, methodHint) {
  const method = String(methodHint || "").toLowerCase();
  if (method.indexOf("bkash") !== -1) return parseBkashSms_(message);
  if (method.indexOf("nagad") !== -1) return parseNagadSms_(message);
  return parseBkashSms_(message) || parseNagadSms_(message);
}

function extractForwardPayload_(event) {
  const params = (event && event.parameter) || {};
  let body = {};
  if (event && event.postData && event.postData.contents) {
    try { body = JSON.parse(event.postData.contents); } catch (error) { body = {}; }
  }
  return {
    token: params.token || params.secret || body.token || body.secret || "",
    message: params.msg || params.text || params.message || params.body ||
      body.msg || body.text || body.message || body.body || "",
    receivedTime: params.time || params.timestamp || body.time || body.receivedTime || new Date().toISOString(),
    forwarderNumber: params["in-number"] || params.from || params.sender || params.senderNumber ||
      body.from || body.sender || body.senderNumber || "",
    sim: params["in-sim"] || params.sim || body.sim || "",
    filterName: params["filter-name"] || params.filterName || params.filter ||
      body.filterName || body.filter || ""
  };
}

function saveForwardedSms_(event) {
  const data = extractForwardPayload_(event);
  const secret = secretToken_();
  if (!secret) throw new Error("SECRET_TOKEN is not configured in Script Properties.");
  if (String(data.token) !== secret) return "UNAUTHORIZED";
  if (!String(data.message).trim()) return "MISSING_MESSAGE";

  const parsed = parsePaymentSms_(data.message, data.filterName);
  const fields = {
    message: { stringValue: String(data.message) },
    receivedTime: { stringValue: String(data.receivedTime) },
    senderNumber: { stringValue: parsed ? (parsed.method === "bkash" ? "bKash" : "NAGAD") : String(data.forwarderNumber) },
    sim: { stringValue: String(data.sim) },
    filterName: { stringValue: String(data.filterName) },
    detectedMethod: { stringValue: parsed ? (parsed.method === "bkash" ? "bKash" : "NAGAD") : "" },
    detectedTrxId: { stringValue: parsed ? parsed.trxId : "" },
    detectedAmount: { doubleValue: parsed ? parsed.amountPaisa / 100 : 0 },
    moneySenderNumber: { stringValue: parsed ? parsed.sender : "" },
    matched: { booleanValue: false },
    source: { stringValue: "sms-forwarder" }
  };

  const response = firestoreFetch_(collectionUrl_(SMS_COLLECTION), {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ fields: fields })
  });
  const code = response.getResponseCode();
  if (code !== 200 && code !== 201) firestoreError_("Save forwarded SMS", response);
  return "SAVED";
}

function verifyFirebaseUser_(idToken) {
  if (!idToken) return null;
  const url = "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(FIREBASE_API_KEY);
  const response = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ idToken: idToken }),
    muteHttpExceptions: true
  });
  if (response.getResponseCode() !== 200) return null;
  const data = JSON.parse(response.getContentText() || "{}");
  const user = data.users && data.users[0];
  if (!user || !user.localId || user.disabled === true) return null;
  return { uid: String(user.localId), email: String(user.email || "") };
}

function getWalletSettings_() {
  const response = firestoreFetch_(API_ROOT + "/" + SETTINGS_DOCUMENT, { method: "get" });
  if (response.getResponseCode() === 404) return {};
  if (response.getResponseCode() !== 200) firestoreError_("Read wallet settings", response);
  const doc = JSON.parse(response.getContentText() || "{}");
  const f = doc.fields || {};
  const settings = {};
  Object.keys(f).forEach(function(key) {
    settings[key] = fieldValue_(f, key);
    if (f[key] && f[key].mapValue) {
      const nested = {};
      const nestedFields = f[key].mapValue.fields || {};
      Object.keys(nestedFields).forEach(function(k) { nested[k] = fieldValue_({ value: nestedFields[k] }, "value"); });
      settings[key] = nested;
    }
  });
  return settings;
}

function getUserDocumentByUid_(uid) {
  const directUrl = collectionUrl_(USERS_COLLECTION) + "/" + encodeURIComponent(uid);
  const direct = firestoreFetch_(directUrl, { method: "get" });
  if (direct.getResponseCode() === 200) return JSON.parse(direct.getContentText());

  const queryUrl = API_ROOT + ":runQuery";
  const queryBody = {
    structuredQuery: {
      from: [{ collectionId: USERS_COLLECTION }],
      where: {
        fieldFilter: {
          field: { fieldPath: "uid" },
          op: "EQUAL",
          value: { stringValue: String(uid) }
        }
      },
      limit: 2
    }
  };
  const response = firestoreFetch_(queryUrl, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(queryBody)
  });
  if (response.getResponseCode() !== 200) firestoreError_("Find user profile", response);
  const rows = JSON.parse(response.getContentText() || "[]");
  const found = rows.filter(function(row) { return row && row.document; });
  if (found.length !== 1) throw new Error(found.length ? "USER_PROFILE_AMBIGUOUS" : "USER_PROFILE_NOT_FOUND");
  return found[0].document;
}

function findExistingTrx_(trxId) {
  const queryUrl = API_ROOT + ":runQuery";
  const queryBody = {
    structuredQuery: {
      from: [{ collectionId: REQUEST_COLLECTION }],
      where: {
        fieldFilter: {
          field: { fieldPath: "trxId" },
          op: "EQUAL",
          value: { stringValue: normalizeTrx_(trxId) }
        },
        compositeFilter: undefined
      },
      limit: 1
    }
  };
  delete queryBody.structuredQuery.where.compositeFilter;
  const response = firestoreFetch_(queryUrl, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(queryBody)
  });
  if (response.getResponseCode() !== 200) firestoreError_("Check duplicate transaction", response);
  const rows = JSON.parse(response.getContentText() || "[]");
  return rows.some(function(row) { return row && row.document; });
}

function findMatchingSms_(method, senderNumber, trxId, amountPaisa) {
  const expectedMethod = String(method).toLowerCase();
  const expectedSender = normalizeNumber_(senderNumber);
  const expectedTrx = normalizeTrx_(trxId);
  const docs = getAllDocuments_(SMS_COLLECTION);
  const matches = [];

  docs.forEach(function(doc) {
    const fields = doc.fields || {};
    if (fieldValue_(fields, "matched") === true) return;

    const message = fieldValue_(fields, "message");
    const parsed = parsePaymentSms_(message, expectedMethod);
    if (!parsed || parsed.method !== expectedMethod) return;

    const storedSender = normalizeNumber_(fieldValue_(fields, "moneySenderNumber") || parsed.sender);
    const storedTrx = normalizeTrx_(fieldValue_(fields, "detectedTrxId") || parsed.trxId);
    const storedMethod = String(fieldValue_(fields, "detectedMethod") || parsed.method).toLowerCase();
    const storedAmount = amountInPaisa_(fieldValue_(fields, "detectedAmount") || (parsed.amountPaisa / 100));

    if (storedMethod === expectedMethod &&
        storedSender === expectedSender &&
        storedTrx === expectedTrx &&
        parsed.sender === expectedSender &&
        parsed.trxId === expectedTrx &&
        parsed.amountPaisa === amountPaisa &&
        storedAmount === amountPaisa) {
      matches.push(doc);
    }
  });
  return matches;
}

function createAutoDeposit_(user, body, smsDoc) {
  const trxId = normalizeTrx_(body.trxId);
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, trxId, Utilities.Charset.UTF_8);
  const suffix = digest.map(function(byte) {
    return ("0" + ((byte + 256) % 256).toString(16)).slice(-2);
  }).join("");
  const requestId = "deposit_" + suffix;

  const userDoc = getUserDocumentByUid_(user.uid);
  if (!userDoc.updateTime || !smsDoc.updateTime) throw new Error("SAFE_COMMIT_PRECONDITION_MISSING");

  const userFields = userDoc.fields || {};
  const oldBalanceValue = fieldValue_(userFields, "depositBalance");
  const oldBalance = Number(oldBalanceValue || 0);
  if (!Number.isFinite(oldBalance) || oldBalance < 0) throw new Error("INVALID_CURRENT_DEPOSIT_BALANCE");

  const amount = amountInPaisa_(body.amount) / 100;
  const newBalance = Math.round((oldBalance + amount) * 100) / 100;
  const oldTotalDeposit = Math.max(0, Number(fieldValue_(userFields, "totalDeposit") || 0));
  const newTotalDeposit = Math.round((oldTotalDeposit + amount) * 100) / 100;
  const userDocName = userDoc.name;
  const requestDocName = "projects/" + PROJECT_ID + "/databases/(default)/documents/" + REQUEST_COLLECTION + "/" + requestId;
  const now = new Date().toISOString();
  const smsId = String(smsDoc.name).split("/").pop();

  const requestFields = {
    type: { stringValue: "deposit" },
    uid: { stringValue: user.uid },
    loginId: { stringValue: String(fieldValue_(userFields, "loginId") || user.email || user.uid) },
    method: { stringValue: String(body.method).toLowerCase() },
    accountNumber: { stringValue: normalizeNumber_(body.senderNumber) },
    trxId: { stringValue: trxId },
    amount: { doubleValue: amount },
    status: { stringValue: "success" },
    createdAt: { stringValue: now },
    smsMatchStatus: { stringValue: "matched" },
    balanceUpdated: { booleanValue: true },
    balanceField: { stringValue: "depositBalance" },
    previousDepositBalance: { doubleValue: oldBalance },
    newDepositBalance: { doubleValue: newBalance },
    smsInboxId: { stringValue: smsId },
    smsMatchedAt: { timestampValue: now }
  };

  const commitBody = {
    writes: [
      {
        update: {
          name: userDocName,
          fields: {
            depositBalance: { doubleValue: newBalance },
            totalDeposit: { doubleValue: newTotalDeposit }
          }
        },
        updateMask: { fieldPaths: ["depositBalance", "totalDeposit"] },
        currentDocument: { updateTime: userDoc.updateTime }
      },
      {
        update: { name: requestDocName, fields: requestFields },
        currentDocument: { exists: false }
      },
      {
        update: {
          name: smsDoc.name,
          fields: {
            matched: { booleanValue: true },
            matchedRequestId: { stringValue: requestId }
          }
        },
        updateMask: { fieldPaths: ["matched", "matchedRequestId"] },
        currentDocument: { updateTime: smsDoc.updateTime }
      }
    ]
  };

  const response = firestoreFetch_(API_ROOT + ":commit", {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(commitBody)
  });
  if (response.getResponseCode() === 200) {
    return {
      success: true,
      status: "success",
      smsMatchStatus: "matched",
      balanceUpdated: true,
      depositBalance: newBalance
    };
  }

  const errorText = response.getContentText() || "";
  if (response.getResponseCode() === 409 || /ALREADY_EXISTS|already exists/i.test(errorText)) {
    return { success: false, code: "DUPLICATE_TRX" };
  }
  if (/FAILED_PRECONDITION|ABORTED|update_time|precondition/i.test(errorText)) {
    return { success: false, code: "BUSY_TRY_AGAIN" };
  }
  firestoreError_("Atomic deposit commit", response);
}

function verifyAndCreateDeposit_(body) {
  const user = verifyFirebaseUser_(body.idToken);
  if (!user) return { success: false, code: "AUTH_FAILED" };

  const method = String(body.method || "").toLowerCase();
  const sender = normalizeNumber_(body.senderNumber);
  const trxId = normalizeTrx_(body.trxId);
  const amountPaisa = amountInPaisa_(body.amount);

  if (["bkash", "nagad"].indexOf(method) === -1 ||
      !validBangladeshMobile_(sender) ||
      !validTrx_(trxId) ||
      amountPaisa <= 0) {
    return { success: false, code: "INVALID_PAYMENT_DETAILS" };
  }

  const settings = getWalletSettings_();
  const gateway = settings[method] || {};
  if (gateway.enabled === false || !String(gateway.number || "")) {
    return { success: false, code: "METHOD_DISABLED" };
  }
  const minDeposit = amountInPaisa_(settings.minDeposit || 0);
  if (minDeposit > 0 && amountPaisa < minDeposit) {
    return { success: false, code: "BELOW_MINIMUM" };
  }

  if (findExistingTrx_(trxId)) return { success: false, code: "DUPLICATE_TRX" };

  const matches = findMatchingSms_(method, sender, trxId, amountPaisa);
  if (matches.length === 0) return { success: false, code: "SMS_NOT_FOUND" };
  if (matches.length !== 1) return { success: false, code: "MULTIPLE_SMS_MATCHES" };

  return createAutoDeposit_(user, body, matches[0]);
}

function doGet(event) {
  try {
    const params = (event && event.parameter) || {};
    if (params.action === "health") {
      return jsonResponse({ ok: true, service: "answer-site-auto-deposit" });
    }
    return ContentService.createTextOutput(saveForwardedSms_(event));
  } catch (error) {
    logError_("SMS GET handler failed", error);
    const status = error && error.httpStatus ? "HTTP_" + error.httpStatus : "SCRIPT_ERROR";
    return ContentService.createTextOutput("SAVE_FAILED:" + status);
  }
}

function doPost(event) {
  let lock = null;
  try {
    let body = {};
    const raw = event && event.postData && event.postData.contents
      ? event.postData.contents : "";
    try { body = raw ? JSON.parse(raw) : {}; } catch (parseError) { body = {}; }

    const params = (event && event.parameter) || {};
    const hasForwardToken = !!(params.token || params.secret || body.token || body.secret);
    const hasForwardMessage = !!(params.msg || params.text || params.message || params.body ||
      body.msg || body.text || body.message || body.body);
    const isForwardRequest = body.action === "forwardSms" ||
      (hasForwardToken && hasForwardMessage);
    if (isForwardRequest) {
      return jsonResponse({ status: saveForwardedSms_(event) });
    }
    if (body.action !== "verifyAndCreateDeposit") {
      return jsonResponse({ success: false, code: "INVALID_ACTION" });
    }

    lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) {
      return jsonResponse({ success: false, code: "BUSY_TRY_AGAIN" });
    }

    return jsonResponse(verifyAndCreateDeposit_(body));
  } catch (error) {
    logError_("POST handler failed", error);
    return jsonResponse({
      success: false,
      code: "SERVICE_ERROR",
      diagnostic: {
        stage: String(error && error.stage || "POST_HANDLER"),
        httpStatus: Number(error && error.httpStatus || 0),
        errorType: error && error.httpStatus ? "FIRESTORE_API_ERROR" : "SERVER_ERROR",
        apiStatus: String(error && error.apiStatus || ""),
        apiMessage: String(error && error.apiMessage || "").replace(/[\\r\\n]+/g, " ").slice(0, 500)
      }
    });
  } finally {
    if (lock && lock.hasLock()) lock.releaseLock();
  }
}