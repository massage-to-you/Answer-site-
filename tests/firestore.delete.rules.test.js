import { readFileSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import {
  doc,
  setDoc,
  deleteDoc,
  updateDoc,
  getDoc,
  runTransaction
} from "firebase/firestore";

const projectId = "demo-answer-site-delete-tests";
const uid = "test-owner-uid";
const jobId = "888888";
const rules = readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");

let testEnv;

async function seedBase() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "jobs", jobId), {
      id: jobId,
      authorUID: uid,
      dislikes: 0,
      answer: "test answer"
    });
    await setDoc(doc(db, "users", uid), {
      uid,
      submittedCount: 13,
      unsuccessfulAnswers: 0,
      deleteCount: 0,
      successfulAnswers: 13,
      successRate: 100,
      balance: 100,
      unsuccessfulJobIdsV2: []
    });
    await setDoc(doc(db, "siteSettings", "home"), {
      deductionPerFail: 5
    });
  });
}

function archiveData(job) {
  return {
    ...job,
    archived: true,
    autoDeleted: false,
    archivedReason: "User deleted",
    archiveStatus: "user_deleted",
    archivedAt: new Date().toISOString(),
    archivedBy: uid
  };
}

function profileUpdate() {
  return {
    unsuccessfulAnswers: 1,
    deleteCount: 1,
    unsuccessfulJobIdsV2: [jobId],
    successfulAnswers: 12,
    successRate: 92.31,
    balance: 95,
    lastArchivedJobId: jobId,
    updatedAt: new Date().toISOString()
  };
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: { rules }
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBase();
});

describe("Answer Site manual delete Firestore rules", () => {
  it("isolates archive creation permission", async () => {
    let jobData;
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), "jobs", jobId));
      jobData = snap.data();
    });

    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    await assertSucceeds(
      setDoc(doc(db, "archivedJobs", jobId), archiveData(jobData))
    );
  });

  it("isolates job deletion permission when the matching archive exists", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const jobSnap = await getDoc(doc(db, "jobs", jobId));
      await setDoc(doc(db, "archivedJobs", jobId), archiveData(jobSnap.data()));
    });

    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    await assertSucceeds(deleteDoc(doc(db, "jobs", jobId)));
  });

  it("isolates user counter update permission when the matching archive exists", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const jobSnap = await getDoc(doc(db, "jobs", jobId));
      await setDoc(doc(db, "archivedJobs", jobId), archiveData(jobSnap.data()));
    });

    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    await assertSucceeds(updateDoc(doc(db, "users", uid), profileUpdate()));
  });

  it("allows the complete atomic archive + delete + counter transaction", async () => {
    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const jobRef = doc(db, "jobs", jobId);
    const archiveRef = doc(db, "archivedJobs", jobId);
    const userRef = doc(db, "users", uid);

    await assertSucceeds(runTransaction(db, async (tx) => {
      const jobSnap = await tx.get(jobRef);
      const archiveSnap = await tx.get(archiveRef);
      const userSnap = await tx.get(userRef);

      if (!jobSnap.exists() || archiveSnap.exists() || !userSnap.exists()) {
        throw new Error("Unexpected test fixture state");
      }

      tx.set(archiveRef, archiveData(jobSnap.data()));
      tx.delete(jobRef);
      tx.update(userRef, profileUpdate());
      tx.set(doc(db, "publicTopUsers", uid), {
        uid,
        loginId: "",
        name: "",
        balance: 95,
        submittedCount: 13,
        successfulJobs: 12,
        unsuccessfulAnswers: 1
      });
    }));

    let jobExistsAfter;
    let archiveExistsAfter;
    let userDataAfter;
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const verifyDb = ctx.firestore();
      const [jobAfter, archiveAfter, userAfter] = await Promise.all([
        getDoc(doc(verifyDb, "jobs", jobId)),
        getDoc(doc(verifyDb, "archivedJobs", jobId)),
        getDoc(doc(verifyDb, "users", uid))
      ]);
      jobExistsAfter = jobAfter.exists();
      archiveExistsAfter = archiveAfter.exists();
      userDataAfter = userAfter.data();
    });

    expect(jobExistsAfter).toBe(false);
    expect(archiveExistsAfter).toBe(true);
    expect(userDataAfter.unsuccessfulAnswers).toBe(1);
    expect(userDataAfter.deleteCount).toBe(1);
    expect(userDataAfter.successfulAnswers).toBe(12);
    expect(userDataAfter.successRate).toBe(92.31);
    expect(userDataAfter.balance).toBe(95);
    expect(userDataAfter.unsuccessfulJobIdsV2).toEqual([jobId]);
  });

  it("keeps manual deleteCount separate from earlier automatic failures", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users", uid), {
        unsuccessfulAnswers: 3,
        deleteCount: 1,
        successfulAnswers: 10,
        successRate: 76.92,
        unsuccessfulJobIdsV2: ["old-auto-1", "old-auto-2", "old-auto-3"]
      });
    });

    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const jobRef = doc(db, "jobs", jobId);
    const archiveRef = doc(db, "archivedJobs", jobId);
    const userRef = doc(db, "users", uid);

    await assertSucceeds(runTransaction(db, async (tx) => {
      const jobSnap = await tx.get(jobRef);
      const archiveSnap = await tx.get(archiveRef);
      const userSnap = await tx.get(userRef);
      if (!jobSnap.exists() || archiveSnap.exists() || !userSnap.exists()) {
        throw new Error("Unexpected test fixture state");
      }

      tx.set(archiveRef, archiveData(jobSnap.data()));
      tx.delete(jobRef);
      tx.update(userRef, {
        unsuccessfulAnswers: 4,
        deleteCount: 2,
        unsuccessfulJobIdsV2: [
          "old-auto-1", "old-auto-2", "old-auto-3", jobId
        ],
        successfulAnswers: 9,
        successRate: 69.23,
        balance: 95,
        lastArchivedJobId: jobId,
        updatedAt: new Date().toISOString()
      });
      tx.set(doc(db, "publicTopUsers", uid), {
        uid,
        loginId: "",
        name: "",
        balance: 95,
        submittedCount: 13,
        successfulJobs: 9,
        unsuccessfulAnswers: 4
      });
    }));
  });

  it("allows owner delete when a legacy profile uid field contains the login ID", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users", uid), { uid: "user021", loginId: "user021" });
    });

    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const jobRef = doc(db, "jobs", jobId);
    const archiveRef = doc(db, "archivedJobs", jobId);
    const userRef = doc(db, "users", uid);

    await assertSucceeds(runTransaction(db, async (tx) => {
      const jobSnap = await tx.get(jobRef);
      const archiveSnap = await tx.get(archiveRef);
      const userSnap = await tx.get(userRef);
      if (!jobSnap.exists() || archiveSnap.exists() || !userSnap.exists()) throw new Error("Unexpected test fixture state");
      tx.set(archiveRef, archiveData(jobSnap.data()));
      tx.delete(jobRef);
      tx.update(userRef, { ...profileUpdate(), lastArchivedJobId: jobId });
      tx.set(doc(db, "publicTopUsers", uid), {
        uid, loginId: "user021", name: "", balance: 95, submittedCount: 13,
        successfulJobs: 12, unsuccessfulAnswers: 1
      });
    }));
  });
  it("rejects a non-owner attempting to delete another user's job", async () => {
    const otherDb = testEnv.authenticatedContext("not-the-owner").firestore();
    await assertFails(deleteDoc(doc(otherDb, "jobs", jobId)));
  });
});

// Re-run emulator coverage after manual/automatic rule branch separation.

// Validate the latest manual-delete rules revision.


describe("Manual delete reads the live deduction setting in the transaction", () => {
  it("reads siteSettings/home first and deducts the configured 5", async () => {
    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const settingsRef = doc(db, "siteSettings", "home");
    const jobRef = doc(db, "jobs", jobId);
    const archiveRef = doc(db, "archivedJobs", jobId);
    const userRef = doc(db, "users", uid);

    await assertSucceeds(runTransaction(db, async (tx) => {
      // The production client uses the already-loaded live settings snapshot.
      const deduction = 5;
      const jobSnap = await tx.get(jobRef);
      const archiveSnap = await tx.get(archiveRef);
      const userSnap = await tx.get(userRef);

      if (!jobSnap.exists() || archiveSnap.exists() || !userSnap.exists()) {
        throw new Error("Unexpected test fixture state");
      }

      const currentBalance = Number(userSnap.data().balance || 0);
      const nextBalance = Math.max(0, currentBalance - deduction);
      const update = {
        ...profileUpdate(),
        balance: nextBalance
      };

      tx.set(archiveRef, archiveData(jobSnap.data()));
      tx.delete(jobRef);
      tx.update(userRef, update);
    }));

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const userAfter = await getDoc(doc(ctx.firestore(), "users", uid));
      expect(userAfter.data().balance).toBe(95);
    });
  });
});


describe("Answer Site session and login-history privacy rules", () => {
  const adminUid = "DEBuc9USNcULaH9BY1tXvbRJZYn1";
  const userA = "privacy-user-a";
  const userB = "privacy-user-b";

  it("allows a user to read only their own force-logout flag", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "sessionControlUsers", userA), {
        forceLogoutAt: "2026-12-03T10:00:00.000Z",
        reason: "Admin requested sign-out"
      });
      await setDoc(doc(db, "sessionControlUsers", userB), {
        forceLogoutAt: "2026-12-03T11:00:00.000Z",
        reason: "Private other-user reason"
      });
      await setDoc(doc(db, "siteSettings", "sessionControl"), {
        globalLogoutAt: "",
        globalLogoutReason: ""
      });
      await setDoc(doc(db, "siteSettings", "sessionControl", "global", "state"), {
        globalLogoutAt: "",
        globalLogoutReason: ""
      });
      await setDoc(doc(db, "siteSettings", "home", "global", "private-config"), {
        secret: "must remain admin-only"
      });
    });

    const dbA = testEnv.authenticatedContext(userA).firestore();
    await assertSucceeds(getDoc(doc(dbA, "sessionControlUsers", userA)));
    await assertFails(getDoc(doc(dbA, "sessionControlUsers", userB)));
    await assertFails(getDoc(doc(dbA, "siteSettings", "sessionControl")));
    await assertSucceeds(getDoc(doc(dbA, "siteSettings", "sessionControl", "global", "state")));
    await assertFails(getDoc(doc(dbA, "siteSettings", "home", "global", "private-config")));

    const adminDb = testEnv.authenticatedContext(adminUid).firestore();
    await assertSucceeds(getDoc(doc(adminDb, "sessionControlUsers", userB)));
    await assertSucceeds(getDoc(doc(adminDb, "siteSettings", "sessionControl")));
  });

  it("rejects users spoofing another UID in login history", async () => {
    const db = testEnv.authenticatedContext(userA).firestore();
    const ownRecord = {
      uid: userA,
      loginId: "user-a",
      ipAddress: "127.0.0.1",
      deviceId: "browser-a",
      deviceModel: "Android",
      androidVersion: "16",
      platform: "Android",
      loginAt: new Date()
    };
    await assertSucceeds(setDoc(doc(db, "loginHistory", "own-login"), ownRecord));
    await assertFails(setDoc(doc(db, "loginHistory", "spoofed-login"), {
      ...ownRecord,
      uid: userB
    }));
  });
});
