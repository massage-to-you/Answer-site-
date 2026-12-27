const PROJECT_ID = "answer-site";
const FIREBASE_API_KEY = "AIzaSyBwyyYafXD8fAJqyFdT8G7eXXmk_zBCKmE";
const SECRET_TOKEN = "PASTE_YOUR_EXISTING_SECRET_HERE";
const SMS_COLLECTION = "projectSmsInbox";
const REQUEST_COLLECTION = "depositWithdrawRequests";
const USERS_COLLECTION = "users";

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function firestoreBase(collectionName) {
  return "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID + "/databases/(default)/documents/" + collectionName;
}

function firestoreHeaders() {
  return { Authorization: "Bearer " + ScriptApp.getOAuthToken() };
}

function getAllDocuments(collectionName) {
  let pageToken = "";
  let all = [];
  do {
    let url = firestoreBase(collectionName) + "?pageSize=1000";
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    const response = UrlFetchApp.fetch(url, {
      method: "get",
      headers: firestoreHeaders(),
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) {
      throw new Error("Firestore read failed (" + collectionName + "): " +
        response.getResponseCode() + " " + response.getContentText());
    }
    const result = JSON.parse(response.getContentText());
    all = all.concat(result.documents || []);
    pageToken = result.nextPageToken || "";
  } while (pageToken);
  return all;
}

function fieldValue(fields, key) {
  const f = (fields || {})[key];
  if (!f) return "";
  if (f.stringValue !== undefined) return f.stringValue;
  if (f.integerValue !== undefined) return Number(f.integerValue);
  if (f.doubleValue !== undefined) return Number(f.doubleValue);
  if (f.booleanValue !== undefined) return Boolean(f.booleanValue);
  if (f.timestampValue !== undefined) return f.timestampValue;
  return "";
}

function normalizeNumber(value) {
  return String(value || "").replace(/\D/g, "").slice(-11);
}

function normalizeAmount(value) {
  const n = Number(String(value || "").replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : -1;
}

function normalizeTrx(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

function parseBkashSms(message) {
  const text = String(message || "");
  const amountMatch = text.match(/You have received\s+Tk\s*([\d,]+(?:\.\d{1,2})?)/i);
  const senderMatch = text.match(/\bfrom\s+(\+?\d[\d\s-]{8,})/i);
  const trxMatch = text.match(/\bTrxID\s+([A-Z0-9]+)/i);
  if (!amountMatch || !senderMatch || !trxMatch) return null;
  return {
    method: "Bkash",
    amount: normalizeAmount(amountMatch[1]),
    sender: normalizeNumber(senderMatch[1]),
    trxId: normalizeTrx(trxMatch[1])
  };
}

function parseNagadSms(message) {
  const text = String(message || "");
  const amountMatch = text.match(/Amount:\s*Tk\s*([\d,]+(?:\.\d{1,2})?)/i);
  const senderMatch = text.match(/Sender:\s*(\+?\d[\d\s-]{8,})/i);
  const trxMatch = text.match(/TxnID:\s*([A-Z0-9]+)/i);
  if (!amountMatch || !senderMatch || !trxMatch) return null;
  return {
    method: "Nagad",
    amount: normalizeAmount(amountMatch[1]),
    sender: normalizeNumber(senderMatch[1]),
    trxId: normalizeTrx(trxMatch[1])
  };
}

function parsePaymentSms(message, methodHint) {
  const m = String(methodHint || "").toLowerCase();
  if (m.includes("bkash")) return parseBkashSms(message);
  if (m.includes("nagad")) return parseNagadSms(message);
  return parseBkashSms(message) || parseNagadSms(message);
}

function verifyFirebaseUser(idToken) {
  if (!idToken) return null;
  const url = "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
    encodeURIComponent(FIREBASE_API_KEY);
  const response = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ idToken: idToken }),
    muteHttpExceptions: true
  });
  if (response.getResponseCode() !== 200) return null;
  const data = JSON.parse(response.getContentText());
  const user = data.users && data.users[0];
  if (!user || !user.localId || user.disabled === true) return null;
  if (!user.providerUserInfo || !user.providerUserInfo.length) return null;
  return { uid: String(user.localId), email: String(user.email || "") };
}

function extractForwardPayload(e) {
  const p = (e && e.parameter) || {};
  let body = {};
  if (e && e.postData && e.postData.contents) {
    try {
      body = JSON.parse(e.postData.contents);
    } catch (_) {
      body = {};
    }
  }
  return {
    token: p.token || body.token || body.secret || "",
    msg: p.msg || body.msg || body.text || body.message || body.body || "",
    time: p.time || body.time || body.receivedTime || new Date().toISOString(),
    senderNumber: p["in-number"] || body.from || body.sender || body.senderNumber || "",
    sim: p["in-sim"] || body.sim || "",
    filterName: p["filter-name"] || body.filterName || body.filter || ""
  };
}

function saveForwardedSms(e) {
  const dataIn = extractForwardPayload(e);
  if (!SECRET_TOKEN || SECRET_TOKEN === "PASTE_YOUR_EXISTING_SECRET_HERE") {
    return "CONFIG_ERROR: Set SECRET_TOKEN";
  }
  if (dataIn.token !== SECRET_TOKEN) return "Unauthorized";
  if (!dataIn.msg) return "Missing message";

  const parsed = parsePaymentSms(dataIn.msg, dataIn.filterName || dataIn.senderNumber);
  const data = {
    fields: {
      message: { stringValue: String(dataIn.msg) },
      receivedTime: { stringValue: String(dataIn.time) },
      senderNumber: { stringValue: String(dataIn.senderNumber) },
      sim: { stringValue: String(dataIn.sim) },
      filterName: { stringValue: String(dataIn.filterName) },
      detectedMethod: { stringValue: parsed ? parsed.method : "" },
      detectedTrxId: { stringValue: parsed ? parsed.trxId : "" },
      detectedAmount: { doubleValue: parsed ? parsed.amount / 100 : 0 },
      matched: { booleanValue: false },
      source: { stringValue: "sms-forwarder-unverified" }
    }
  };

  const response = UrlFetchApp.fetch(firestoreBase(SMS_COLLECTION), {
    method: "post",
    contentType: "application/json",
    headers: firestoreHeaders(),
    payload: JSON.stringify(data),
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  return (code === 200 || code === 201)
    ? "SAVED"
    : "SAVE_FAILED: " + response.getContentText();
}

function findMatchingSms(method, senderNumber, trxId, amount) {
  const expectedMethod = String(method || "").toLowerCase();
  const expectedSender = normalizeNumber(senderNumber);
  const expectedTrx = normalizeTrx(trxId);
  const expectedAmount = normalizeAmount(amount);
  const docs = getAllDocuments(SMS_COLLECTION);
  const matches = [];

  docs.forEach(function(doc) {
    const f = doc.fields || {};
    if (fieldValue(f, "matched") === true) return;

    const rawMsg = fieldValue(f, "message");
    const filterName = String(fieldValue(f, "filterName") || "").toLowerCase();
    const detectedMethod = String(fieldValue(f, "detectedMethod") || "").toLowerCase();
    const parsedMethod = detectedMethod || (parseBkashSms(rawMsg) ? "bkash" : (parseNagadSms(rawMsg) ? "nagad" : ""));

    if (expectedMethod.includes("bkash") && parsedMethod !== "bkash" && !filterName.includes("bkash")) return;
    if (expectedMethod.includes("nagad") && parsedMethod !== "nagad" && !filterName.includes("nagad")) return;

    const sms = parsePaymentSms(rawMsg, method);
    if (!sms) return;
    if (sms.trxId === expectedTrx &&
        sms.sender === expectedSender &&
        sms.amount === expectedAmount) {
      matches.push(doc);
    }
  });
  return matches;
}

function findExistingTrx(trxId) {
  const wanted = normalizeTrx(trxId);
  const url = "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID + "/databases/(default)/documents:runQuery";
  const queryBody = {
    structuredQuery: {
      from: [{ collectionId: REQUEST_COLLECTION }],
      where: {
        fieldFilter: {
          field: { fieldPath: "trxId" },
          op: "EQUAL",
          value: { stringValue: wanted }
        }
      },
      limit: 1
    }
  };
  const response = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    headers: firestoreHeaders(),
    payload: JSON.stringify(queryBody),
    muteHttpExceptions: true
  });
  if (response.getResponseCode() === 200) {
    const rows = JSON.parse(response.getContentText() || "[]");
    if (Array.isArray(rows) && rows.some(r => r && r.document)) return true;
  }
  return getAllDocuments(REQUEST_COLLECTION).some(function(doc) {
    return normalizeTrx(fieldValue(doc.fields || {}, "trxId")) === wanted;
  });
}

function getUserDocumentByUid(uid) {
  const directUrl = firestoreBase(USERS_COLLECTION) + "/" + encodeURIComponent(uid);
  const directResponse = UrlFetchApp.fetch(directUrl, {
    method: "get",
    headers: firestoreHeaders(),
    muteHttpExceptions: true
  });
  if (directResponse.getResponseCode() === 200) {
    return JSON.parse(directResponse.getContentText());
  }

  const queryUrl = "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID + "/databases/(default)/documents:runQuery";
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
      limit: 1
    }
  };
  const response = UrlFetchApp.fetch(queryUrl, {
    method: "post",
    contentType: "application/json",
    headers: firestoreHeaders(),
    payload: JSON.stringify(queryBody),
    muteHttpExceptions: true
  });
  if (response.getResponseCode() !== 200) {
    throw new Error("Could not find user profile: " + response.getContentText());
  }
  const rows = JSON.parse(response.getContentText() || "[]");
  const row = rows.find(function(item) { return item && item.document; });
  if (!row) throw new Error("USER_PROFILE_NOT_FOUND");
  return row.document;
}

function createAutoDeposit(user, body, smsDoc) {
  const trx = normalizeTrx(body.trxId);
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, trx, Utilities.Charset.UTF_8
  );
  const suffix = digest.map(function(b) {
    return ("0" + ((b + 256) % 256).toString(16)).slice(-2);
  }).join("");
  const requestDocId = "deposit_" + suffix;

  const userDoc = getUserDocumentByUid(user.uid);
  const userFields = userDoc.fields || {};
  const oldDeposit = Number(fieldValue(userFields, "depositBalance") || 0);
  const amount = Number(Number(body.amount).toFixed(2));
  const newDeposit = Number((oldDeposit + amount).toFixed(2));
  const userDocName = userDoc.name;
  const smsDocName = smsDoc.name;

  if (!userDoc.updateTime || !smsDoc.updateTime) {
    throw new Error("Missing Firestore updateTime; cannot safely commit deposit.");
  }

  const requestDocName = firestoreBase(REQUEST_COLLECTION) + "/" + requestDocId;
  const requestFields = {
    type: { stringValue: "deposit" },
    uid: { stringValue: user.uid },
    loginId: { stringValue: String(body.loginId || user.email || user.uid) },
    method: { stringValue: String(body.method) },
    accountNumber: { stringValue: normalizeNumber(body.senderNumber) },
    trxId: { stringValue: trx },
    amount: { doubleValue: amount },
    status: { stringValue: "success" },
    createdAt: { stringValue: new Date().toISOString() },
    smsMatchStatus: { stringValue: "matched" },
    balanceUpdated: { booleanValue: true },
    balanceField: { stringValue: "depositBalance" },
    previousDepositBalance: { doubleValue: oldDeposit },
    newDepositBalance: { doubleValue: newDeposit },
    smsInboxId: { stringValue: String(smsDocName.split("/").pop()) },
    smsMatchedAt: { timestampValue: new Date().toISOString() }
  };

  const commitUrl = "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID + "/databases/(default)/documents:commit";
  const commitBody = {
    writes: [
      {
        update: {
          name: userDocName,
          fields: { depositBalance: { doubleValue: newDeposit } }
        },
        updateMask: { fieldPaths: ["depositBalance"] },
        currentDocument: { updateTime: userDoc.updateTime }
      },
      {
        update: {
          name: requestDocName,
          fields: requestFields
        },
        currentDocument: { exists: false }
      },
      {
        update: {
          name: smsDocName,
          fields: {
            matched: { booleanValue: true },
            matchedRequestId: { stringValue: requestDocId }
          }
        },
        updateMask: { fieldPaths: ["matched", "matchedRequestId"] },
        currentDocument: { updateTime: smsDoc.updateTime }
      }
    ]
  };

  const response = UrlFetchApp.fetch(commitUrl, {
    method: "post",
    contentType: "application/json",
    headers: firestoreHeaders(),
    payload: JSON.stringify(commitBody),
    muteHttpExceptions: true
  });

  const responseCode = response.getResponseCode();
  const responseText = response.getContentText();
  if (responseCode === 200) {
    return { success: true, status: "success", smsMatchStatus: "matched",
      balanceUpdated: true, depositBalance: newDeposit };
  }

  if (responseCode === 409 || /ALREADY_EXISTS|already exists|document already exists/i.test(responseText)) {
    return { success: false, code: "DUPLICATE_TRX" };
  }
  if (responseCode === 400 && /FAILED_PRECONDITION|update_time|precondition/i.test(responseText)) {
    throw new Error("Concurrent profile/SMS update detected. Please submit once again.");
  }
  throw new Error("Atomic deposit commit failed (" + responseCode + "): " + responseText);
}

function verifyAndCreateDeposit(body) {
  const user = verifyFirebaseUser(body.idToken);
  if (!user) return { success: false, code: "AUTH_FAILED" };

  const method = String(body.method || "");
  const sender = String(body.senderNumber || "").trim();
  const trx = normalizeTrx(body.trxId);
  const amount = Number(body.amount);

  if (!/^(bkash|nagad)$/i.test(method) ||
      !/^01\d{9}$/.test(normalizeNumber(sender)) ||
      !trx || !Number.isFinite(amount) || amount <= 0) {
    return { success: false, code: "INVALID_PAYMENT_DETAILS" };
  }

  if (findExistingTrx(trx)) {
    return { success: false, code: "DUPLICATE_TRX" };
  }

  const matches = findMatchingSms(method, sender, trx, amount);
  if (matches.length === 0) {
    return { success: false, code: "SMS_NOT_FOUND" };
  }
  if (matches.length !== 1) {
    return { success: false, code: "INVALID_PAYMENT_DETAILS",
      message: "More than one matching SMS record was found." };
  }

  return createAutoDeposit(user, body, matches[0]);
}

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (p.action === "health") {
      return jsonResponse({ ok: true, service: "answer-site-sms-verifier" });
    }
    return ContentService.createTextOutput(saveForwardedSms(e));
  } catch (err) {
    return ContentService.createTextOutput("SAVE_FAILED: " + err.message);
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(
      e && e.postData && e.postData.contents
        ? e.postData.contents : "{}"
    );
    if (body.action === "forwardSms") {
      return jsonResponse({ status: saveForwardedSms(e) });
    }
    if (body.action !== "verifyAndCreateDeposit") {
      return jsonResponse({ success: false, code: "INVALID_ACTION" });
    }
    return jsonResponse(verifyAndCreateDeposit(body));
  } catch (err) {
    return jsonResponse({
      success: false,
      code: "SERVICE_ERROR",
      message: String(err && err.message ? err.message : err)
    });
  }
}
