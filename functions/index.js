const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();

const ADMIN_UID = "DEBuc9USNcULaH9BY1";
const db = getFirestore();

async function deleteMatchingDocuments(collectionName, fields, values) {
  const refs = new Map();
  for (const field of fields) {
    for (const value of values) {
      if (!value) continue;
      const snapshot = await db.collection(collectionName).where(field, "==", value).get();
      snapshot.docs.forEach((doc) => refs.set(doc.ref.path, doc.ref));
    }
  }
  const docs = [...refs.values()];
  for (let offset = 0; offset < docs.length; offset += 400) {
    const batch = db.batch();
    docs.slice(offset, offset + 400).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
  return docs.length;
}

exports.adminDeleteUser = onCall({ region: "asia-south1" }, async (request) => {
  if (!request.auth || request.auth.uid !== ADMIN_UID) {
    throw new HttpsError("permission-denied", "Only the authorized Answer Site admin can delete users.");
  }

  const uid = String(request.data?.uid || "").trim();
  if (!uid || uid === ADMIN_UID) {
    throw new HttpsError("invalid-argument", "A valid non-admin user UID is required.");
  }

  const userRef = db.collection("users").doc(uid);
  const profile = await userRef.get();
  if (!profile.exists) {
    throw new HttpsError("not-found", "The user profile was not found.");
  }

  const data = profile.data() || {};
  const loginId = String(data.loginId || data.uid || "").trim();
  const values = [...new Set([uid, loginId].filter(Boolean))];

  // Remove records owned by this user while retaining admin activity/audit logs.
  const related = [
    ["loginHistory", ["uid", "loginId"]],
    ["jobs", ["authorUID", "authorLoginId", "loginId", "submitterUid"]],
    ["renewRequests", ["uid", "userId", "loginId"]],
    ["depositWithdrawRequests", ["uid", "userId", "loginId"]],
    ["supportTickets", ["uid", "userId", "loginId"]],
    ["userKycNotes", ["uid", "userId", "loginId"]]
  ];

  try {
    await getAuth().deleteUser(uid);
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
  }

  let removedRecords = 0;
  for (const [collectionName, fields] of related) {
    removedRecords += await deleteMatchingDocuments(collectionName, fields, values);
  }

  await db.recursiveDelete(userRef);
  return { success: true, uid, loginId, removedRecords };
});
