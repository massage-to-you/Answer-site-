import fs from "node:fs";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { doc, setDoc, runTransaction } from "firebase/firestore";

const env = await initializeTestEnvironment({
  projectId: "answer-site-rules-test",
  firestore: { rules: fs.readFileSync("firestore.rules", "utf8") }
});
try {
  const uid = "PEJ2W9sBMrTRUC52YH3CxfHNlgq2";
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, "siteSettings/home"), { deductionPerFail: 5 });
    await setDoc(doc(db, "users/" + uid), {
      uid: "user001", submittedCount: 5, unsuccessfulAnswers: 0,
      successfulAnswers: 5, successRate: 100, balance: 1905,
      balanceOverride: 1905, unsuccessfulJobIds: []
    });
    await setDoc(doc(db, "jobs/121212"), {
      id: "121212", jobId: "121212", jobName: "Fixture",
      answer: "Old answer", authorUID: uid,
      failureTrackingId: "1d0b18d2-1fa3-423d-803d-74908e5c471c"
    });
  });

  const db = env.authenticatedContext(uid).firestore();
  const jobRef = doc(db, "jobs/121212");
  const userRef = doc(db, "users/" + uid);
  await assertSucceeds(runTransaction(db, async tx => {
    const jobSnap = await tx.get(jobRef);
    const userSnap = await tx.get(userRef);
    const settingsSnap = await tx.get(doc(db, "siteSettings/home"));
    const job = jobSnap.data(), user = userSnap.data();
    const failedId = job.failureTrackingId || "121212";
    const failedIds = [...(user.unsuccessfulJobIds || []), failedId];
    const unsuccessful = user.unsuccessfulAnswers + 1;
    const successful = Math.max(0, user.submittedCount - unsuccessful);
    const balance = Math.max(0, user.balance - settingsSnap.data().deductionPerFail);
    const eventId = "rules-test-event-001";
    tx.update(jobRef, {
      answer: "Updated answer", edited: true, editCount: 1,
      lastUpdateEventId: eventId, updatedAt: "2026-12-02T00:00:00.000Z"
    });
    tx.update(userRef, {
      unsuccessfulJobIds: failedIds, lastUpdatedJobId: "121212",
      lastAnswerUpdateEventId: eventId, unsuccessfulAnswers: unsuccessful,
      successfulAnswers: successful, successRate: successful / user.submittedCount * 100,
      balance, balanceOverride: balance, updatedAt: "2026-12-02T00:00:00.000Z"
    });
  }));

  const stranger = env.authenticatedContext("not-the-author").firestore();
  await assertFails(runTransaction(stranger, async tx => {
    const ref = doc(stranger, "jobs/121212");
    await tx.get(ref);
    tx.update(ref, { answer: "Unauthorized" });
  }));
  console.log("PASS: owner atomic answer update, deduction, and stats");
  console.log("PASS: unauthorized answer edit denied");
} finally {
  await env.cleanup();
}
