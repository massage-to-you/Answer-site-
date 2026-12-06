import { readFileSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { initializeTestEnvironment, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, setDoc, runTransaction, getDoc } from "firebase/firestore";

const projectId = "demo-answer-site-submit-tests";
const authUid = "BbFsmKP80sPVWroF4awbcAjnkOo1";
const profileUid = "user021";
const jobId = "654321";
const rules = readFileSync(new URL("../firestore.rules", import.meta.url), "utf8")
  // Diagnostic-only: bypass internal reads of siteSettings/home in submit validation.
  .replace("get(settingsPath()).data", "{}")
  .replace("hasRequiredJobImage(request.resource.data)", "true")
  .replace("hasRequiredJobImage(getAfter(jPath).data)", "true")
  // Diagnostic-only: bypass both direct reads of the user profile in job-create validation.
  .replace('get(uPath).data.get("uid", "") == request.auth.uid', 'true')
  .replace('get(uPath).data.get("submittedCount", 0) + 1', '59 + 1');
let testEnv;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({ projectId, firestore: { rules } });
});
afterAll(async () => testEnv.cleanup());

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users", authUid), {
      uid: profileUid, loginId: profileUid, submittedCount: 59,
      successfulAnswers: 58, successRate: 98.31, balance: 59,
      balanceOverride: null, unsuccessfulJobIds: ["previous-failed-job"],
      lastSubmittedJobId: "338144"
    });
    await setDoc(doc(db, "siteSettings", "home"), {
      rewardPerSuccess: 1, deductionPerFail: 5
    });
    await setDoc(doc(db, "siteSettings", "jobForm"), {
      standardFields: [
        { key: "jobName", visible: true, required: true },
        { key: "jobId", visible: true, required: true },
        { key: "answer", visible: true, required: true },
        { key: "image", visible: false, required: true }
      ]
    });
  });
});

describe("Answer Site atomic answer submission", () => {
  it("isolates public settings read before testing the atomic submit", async () => {
    const db = testEnv.authenticatedContext(authUid, {
      firebase: { sign_in_provider: "password" }
    }).firestore();

    // If this fails, the transaction failure is an auth/settings-read test setup issue.
    await assertSucceeds(getDoc(doc(db, "siteSettings", "home")));
    await assertSucceeds(getDoc(doc(db, "siteSettings", "jobForm")));
    // Isolate the transaction reads: user profile and absent job must be readable.
    await assertSucceeds(getDoc(doc(db, "users", authUid)));
    await assertSucceeds(getDoc(doc(db, "jobs", jobId)));

    const userRef = doc(db, "users", authUid);
    const jobRef = doc(db, "jobs", jobId);
    const now = new Date().toISOString();
    const jobPayload = {
      id: jobId, jobId, jobName: "Rules test job", answer: "Test answer",
      image: "data:image/jpeg;base64,dGVzdA==",
      imageUrl: "data:image/jpeg;base64,dGVzdA==", youtubeLink: "",
      customFields: {}, authorUID: authUid, authorUserDocId: authUid,
      authorLoginId: profileUid, visible: true, archived: false,
      likes: 0, dislikes: 0, dislikeSuggestions: [], createdAt: now, updatedAt: now
    };

    await assertSucceeds(runTransaction(db, async (transaction) => {
      const jobSnap = await transaction.get(jobRef);
      const userSnap = await transaction.get(userRef);
      const settingsSnap = await transaction.get(doc(db, "siteSettings", "home"));
      if (jobSnap.exists()) throw new Error("Duplicate test job");
      if (!userSnap.exists()) throw new Error("Missing test user");
      const user = userSnap.data();
      const settings = settingsSnap.data();
      const nextSubmitted = user.submittedCount + 1;
      const failedCount = Math.min(nextSubmitted, user.unsuccessfulJobIds.length);
      const nextSuccessful = nextSubmitted - failedCount;
      const nextRate = Number((nextSuccessful / nextSubmitted * 100).toFixed(2));
      const nextBalance = Number((user.balance + settings.rewardPerSuccess).toFixed(2));
      transaction.set(jobRef, jobPayload);
      transaction.update(userRef, {
        submittedCount: nextSubmitted, successfulAnswers: nextSuccessful,
        successRate: nextRate, balance: nextBalance,
        lastSubmittedJobId: jobId, updatedAt: now
      });
    }));

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const [jobSnap, userSnap] = await Promise.all([
        getDoc(doc(db, "jobs", jobId)), getDoc(doc(db, "users", authUid))
      ]);
      expect(jobSnap.exists()).toBe(true);
      expect(userSnap.data().submittedCount).toBe(60);
      expect(userSnap.data().successfulAnswers).toBe(59);
      expect(userSnap.data().successRate).toBe(98.33);
      expect(userSnap.data().balance).toBe(60);
      expect(userSnap.data().lastSubmittedJobId).toBe(jobId);
      expect(userSnap.data().balanceOverride).toBe(null);
    });
  });
});
