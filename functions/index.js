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

// User-requested recoverable deletion of the signed-in user's own answer.
// Admin SDK performs the paired archive/delete/statistics transaction after
// verifying the authenticated owner; client Firestore rules are not bypassed
// for any other user or document.
exports.deleteOwnAnswer = onCall({ region: "asia-south1" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in again.");
  }

  const uid = request.auth.uid;
  const jobId = String(request.data?.jobId || "").trim();
  if (!jobId || jobId.length > 200) {
    throw new HttpsError("invalid-argument", "A valid answer ID is required.");
  }

  const jobRef = db.collection("jobs").doc(jobId);
  const archiveRef = db.collection("archivedJobs").doc(jobId);

  let userRef = db.collection("users").doc(uid);
  let userProfile = await userRef.get();
  if (!userProfile.exists) {
    const profileQuery = await db.collection("users")
      .where("uid", "==", uid).limit(1).get();
    if (profileQuery.empty) {
      throw new HttpsError("failed-precondition", "User profile not found. Please contact Admin.");
    }
    userRef = profileQuery.docs[0].ref;
    userProfile = profileQuery.docs[0];
  }

  const profileData = userProfile.data() || {};
  if (profileData.uid && String(profileData.uid) !== uid) {
    throw new HttpsError("permission-denied", "This profile does not belong to the signed-in user.");
  }

  const archivedAt = new Date().toISOString();

  await db.runTransaction(async (transaction) => {
    const jobSnap = await transaction.get(jobRef);
    const userSnap = await transaction.get(userRef);
    const archiveSnap = await transaction.get(archiveRef);

    if (!jobSnap.exists) {
      throw new HttpsError("not-found", "This answer is no longer available.");
    }
    if (!userSnap.exists) {
      throw new HttpsError("failed-precondition", "User profile not found. Please contact Admin.");
    }
    if (archiveSnap.exists) {
      throw new HttpsError("already-exists", "An archive record already exists for this answer.");
    }

    const job = jobSnap.data() || {};
    const user = userSnap.data() || {};
    if (String(job.authorUID || "") !== uid) {
      throw new HttpsError("permission-denied", "You can only delete your own submitted answers.");
    }

    const oldIds = Array.isArray(user.unsuccessfulJobIds) ? [...user.unsuccessfulJobIds] : [];
    const failureId =
      (typeof job.failureTrackingId === "string" && job.failureTrackingId.trim())
        ? job.failureTrackingId
        : ((typeof job.id === "string" && job.id.trim()) ? job.id : jobId);
    const alreadyFailed = oldIds.some(id => id === failureId);
    const nextIds = alreadyFailed ? oldIds : [...oldIds, failureId];

    const submitted = user.submittedCount == null ? 0 : user.submittedCount;
    const previousUnsuccessful = user.unsuccessfulAnswers == null ? 0 : user.unsuccessfulAnswers;
    if (typeof submitted !== "number" || submitted < 0 ||
        typeof previousUnsuccessful !== "number" || previousUnsuccessful < 0) {
      throw new HttpsError("failed-precondition", "Your answer statistics have an invalid data type. Please contact Admin.");
    }

    const unsuccessful = previousUnsuccessful + (alreadyFailed ? 0 : 1);
    const successful = Math.max(0, submitted - unsuccessful);

    transaction.create(archiveRef, {
      ...job,
      archived: true,
      autoDeleted: false,
      archivedReason: "User deleted",
      archiveStatus: "user_deleted",
      archivedAt,
      archivedBy: uid
    });
    transaction.delete(jobRef);
    transaction.update(userRef, {
      unsuccessfulJobIds: nextIds,
      unsuccessfulAnswers: unsuccessful,
      successfulAnswers: successful,
      successRate: submitted ? Number((successful / submitted * 100).toFixed(2)) : 0,
      lastUserDeletedJobId: jobId,
      updatedAt: archivedAt
    });
  });

  return { success: true, jobId };
});
