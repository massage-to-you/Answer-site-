const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();

const ADMIN_UID = "DEBuc9USNcULaH9BY1tXvbRJZYn1";
const db = getFirestore();

async function deleteMatchingDocuments(collectionName, fields, values, recursive = false) {
  const refs = new Map();
  for (const field of fields) {
    for (const value of values) {
      if (!value) continue;
      const snapshot = await db.collection(collectionName).where(field, "==", value).get();
      snapshot.docs.forEach((item) => refs.set(item.ref.path, item.ref));
    }
  }
  const docs = [...refs.values()];
  if (recursive) {
    // Job documents can contain reactions/dislikes subcollections; remove those too.
    for (const ref of docs) await db.recursiveDelete(ref);
  } else {
    for (let offset = 0; offset < docs.length; offset += 400) {
      const batch = db.batch();
      docs.slice(offset, offset + 400).forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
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
    // Submitted jobs and archived jobs; recursively remove job reactions/dislikes too.
    ["jobs", ["authorUID", "authorLoginId", "loginId"], true],
    ["archivedJobs", ["authorUID", "authorLoginId", "loginId"], false],
    // User payment, renewal and login history.
    ["renewRequests", ["uid", "loginId", "userId"], false],
    ["depositWithdrawRequests", ["uid", "loginId", "userId"], false],
    ["loginHistory", ["uid", "loginId"], false],
    // Other records explicitly linked to the deleted account.
    ["supportTickets", ["uid", "loginId", "userId"], false],
    ["userKycNotes", ["uid", "loginId", "userId"], false]
  ];

  try {
    await getAuth().deleteUser(uid);
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
  }

  let removedRecords = 0;
  for (const [collectionName, fields, recursive] of related) {
    removedRecords += await deleteMatchingDocuments(collectionName, fields, values, recursive);
  }

  await db.recursiveDelete(userRef);
  return { success: true, uid, loginId, removedRecords };
});
