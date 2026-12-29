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
  getDoc,
  runTransaction
} from "firebase/firestore";

const projectId = "demo-answer-site-submit-tests";
const uid = "submit-owner-uid";
const jobId = "submit-job-78";
const rules = readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");

let testEnv;

async function seedUser() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "users", uid), {
      uid,
      submittedCount: 77,
      successfulAnswers: 68,
      successRate: 88.31,
      balance: 80,
      unsuccessfulAnswers: 9,
      unsuccessfulJobIds: [
        "failed-01", "failed-02", "failed-03",
        "failed-04", "failed-05", "failed-06",
        "failed-07", "failed-08", "failed-09"
      ]
    });
  });
}

function jobPayload() {
  return {
    id: jobId,
    jobId,
    jobName: "Submission rules test",
    answer: "Test answer",
    image: "https://example.com/test-image.jpg",
    imageUrl: "https://example.com/test-image.jpg",
    authorUID: uid,
    authorUserDocId: uid,
    authorLoginId: "test-user",
    visible: true,
    archived: false,
    likes: 0,
    dislikes: 0,
    dislikeSuggestions: [],
    createdAt: new Date(),
    updatedAt: new Date()
  };
}

function userUpdate() {
  return {
    submittedCount: 78,
    successfulAnswers: 69,
    successRate: 88.46,
    lastSubmittedJobId: jobId,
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
  await seedUser();
});

describe("Answer Site atomic job submission rules", () => {
  it("allows the production-shaped atomic job create and user statistics update", async () => {
    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const jobRef = doc(db, "jobs", jobId);
    const userRef = doc(db, "users", uid);

    await assertSucceeds(runTransaction(db, async (tx) => {
      const [jobSnap, userSnap] = await Promise.all([
        tx.get(jobRef),
        tx.get(userRef)
      ]);

      if (jobSnap.exists() || !userSnap.exists()) {
        throw new Error("Unexpected submission test fixture state");
      }

      tx.set(jobRef, jobPayload());
      tx.update(userRef, userUpdate());
    }));

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const dbAdmin = ctx.firestore();
      const [jobAfter, userAfter] = await Promise.all([
        getDoc(doc(dbAdmin, "jobs", jobId)),
        getDoc(doc(dbAdmin, "users", uid))
      ]);

      expect(jobAfter.exists()).toBe(true);
      expect(userAfter.data().submittedCount).toBe(78);
      expect(userAfter.data().successfulAnswers).toBe(69);
      expect(userAfter.data().successRate).toBe(88.46);
      expect(userAfter.data().balance).toBe(80);
      expect(userAfter.data().lastSubmittedJobId).toBe(jobId);
    });
  });

  it("rejects a job without the authenticated author's UID", async () => {
    const db = testEnv.authenticatedContext(uid, { firebase: { sign_in_provider: "password" } }).firestore();
    const jobRef = doc(db, "jobs", jobId);

    await assertFails(
      setDoc(jobRef, {
        ...jobPayload(),
        authorUID: "someone-else"
      })
    );
  });
});


describe("Username reservation rules", () => {
  const username = "fresh-user-123";
  const payload = (uid) => ({
    uid,
    username,
    email: "fresh@example.com",
    createdAt: new Date().toISOString()
  });

  it("allows an email/password account to create its own username reservation", async () => {
    const db = testEnv.authenticatedContext("fresh-auth-uid", {
      email: "fresh@example.com",
      firebase: { sign_in_provider: "password" }
    }).firestore();

    await assertSucceeds(setDoc(doc(db, "usernames", username), payload("fresh-auth-uid")));
  });

  it("rejects an anonymous account from reserving a username", async () => {
    const db = testEnv.authenticatedContext("demo-auth-uid", {
      firebase: { sign_in_provider: "anonymous" }
    }).firestore();

    await assertFails(setDoc(doc(db, "usernames", username), payload("demo-auth-uid")));
  });

  it("rejects reserving a username for another UID", async () => {
    const db = testEnv.authenticatedContext("fresh-auth-uid", {
      email: "fresh@example.com",
      firebase: { sign_in_provider: "password" }
    }).firestore();

    await assertFails(setDoc(doc(db, "usernames", username), payload("someone-else")));
  });
});
