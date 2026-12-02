import fs from "node:fs";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { doc, setDoc, updateDoc, runTransaction } from "firebase/firestore";

const env = await initializeTestEnvironment({
  projectId: "answer-site-rules-test",
  firestore: { rules: fs.readFileSync("firestore.rules", "utf8") }
});
const uid = "PEJ2W9sBMrTRUC52YH3CxfHNlgq2";
const failureId = "1d0b18d2-1fa3-423d-803d-74908e5c471c";
const eventId = "rules-test-event-001";
const stamp = "2026-12-02T00:00:00.000Z";

async function seed(jobId, edited = false) {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, "siteSettings/home"), { deductionPerFail: 5 });
    await setDoc(doc(db, "users/" + uid), {
      uid: "user001", submittedCount: 5, unsuccessfulAnswers: edited ? 1 : 0,
      successfulAnswers: edited ? 4 : 5, successRate: edited ? 80 : 100,
      balance: edited ? 1900 : 1905, balanceOverride: edited ? 1900 : 1905,
      unsuccessfulJobIds: edited ? [failureId] : [],
      ...(edited ? { lastUpdatedJobId: jobId, lastAnswerUpdateEventId: eventId } : {})
    });
    await setDoc(doc(db, "jobs/" + jobId), {
      id: jobId, jobId, jobName: "Fixture",
      answer: edited ? "Updated answer" : "Old answer", authorUID: uid,
      failureTrackingId: failureId,
      ...(edited ? { edited: true, editCount: 1, lastUpdateEventId: eventId, updatedAt: stamp } : {})
    });
  });
}

async function isolatedJobUpdate() {
  await seed("job-only");
  const db = env.authenticatedContext(uid).firestore();
  await assertSucceeds(updateDoc(doc(db, "jobs/job-only"), {
    answer: "Updated answer", edited: true, editCount: 1,
    lastUpdateEventId: eventId, updatedAt: stamp
  }));
  console.log("PASS: isolated job update");
}

async function isolatedUserUpdate() {
  await seed("user-only", true);
  const db = env.authenticatedContext(uid).firestore();
  await assertSucceeds(updateDoc(doc(db, "users/" + uid), {
    unsuccessfulJobIds: [failureId], lastUpdatedJobId: "user-only",
    lastAnswerUpdateEventId: eventId, unsuccessfulAnswers: 1,
    successfulAnswers: 4, successRate: 80,
    balance: 1900, balanceOverride: 1900, updatedAt: stamp
  }));
  console.log("PASS: isolated user update");
}

async function atomicUpdate() {
  await seed("atomic");
  const db = env.authenticatedContext(uid).firestore();
  const jobRef = doc(db, "jobs/atomic");
  const userRef = doc(db, "users/" + uid);
  await assertSucceeds(runTransaction(db, async tx => {
    await tx.get(jobRef);
    await tx.get(userRef);
    await tx.get(doc(db, "siteSettings/home"));
    tx.update(jobRef, {
      answer: "Updated answer", edited: true, editCount: 1,
      lastUpdateEventId: eventId, updatedAt: stamp
    });
    tx.update(userRef, {
      unsuccessfulJobIds: [failureId], lastUpdatedJobId: "atomic",
      lastAnswerUpdateEventId: eventId, unsuccessfulAnswers: 1,
      successfulAnswers: 4, successRate: 80,
      balance: 1900, balanceOverride: 1900, updatedAt: stamp
    });
  }));
  console.log("PASS: atomic owner answer update");
}

try {
  for (const [name, test] of [
    ["isolated job update", isolatedJobUpdate],
    ["isolated user update", isolatedUserUpdate],
    ["atomic update", atomicUpdate]
  ]) {
    try { await test(); }
    catch (e) { console.error("FAIL:", name, e.message); throw e; }
  }
  const stranger = env.authenticatedContext("not-the-author").firestore();
  await assertFails(updateDoc(doc(stranger, "jobs/atomic"), { answer: "Unauthorized" }));
  console.log("PASS: unauthorized answer edit denied");
} finally {
  await env.cleanup();
}
