import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { createResendProvider } from "../lib/email/providers/resend.ts";
import {
  adminRetailerSignupNotificationIdempotencyKey,
  adminWorkerSignupNotificationIdempotencyKey,
  buildAdminRetailerSignupNotificationEmail,
  buildAdminWorkerSignupNotificationEmail,
  buildRetailerReminderEmail,
  buildRetailerWelcomeEmail,
  buildWorkerWelcomeEmail,
  createInMemoryWorkflowRepository,
  DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
  executeAdminRetailerSignupNotification,
  executeAdminWorkerSignupNotification,
  executeRetailerReminderJob,
  executeRetailerWelcomeEmail,
  executeWorkerWelcomeEmail,
  normaliseSiteUrl,
  PERMANENT_ADMIN_SIGNUP_NOTIFICATION_EMAIL,
  resolveAdminSignupNotificationRecipients,
  resolveGreetingFirstName,
  RETAILER_REMINDER_INTERVAL_MS,
  TEMPORARY_ADMIN_SIGNUP_NOTIFICATION_EMAIL,
} from "../lib/email/workflows.ts";

function createMockEmailEnvironment(options = { shouldFail: false }) {
  const sentMessages = [];
  let failFlag = Boolean(options.shouldFail);

  const provider = {
    id: "mock_resend",
    async send(message) {
      if (failFlag) {
        throw new Error("Simulated SMTP/API provider outage");
      }
      const id = `msg_${sentMessages.length + 1}`;
      sentMessages.push({ ...message, providerMessageId: id });
      return { providerMessageId: id };
    },
  };

  return {
    sentMessages,
    setShouldFail(next) {
      failFlag = Boolean(next);
    },
    getEmailProvider() {
      return {
        configured: true,
        provider,
        from: "ShiftSupport <noreply@shiftsupport.com>",
      };
    },
  };
}

const BASE_TIME = Date.parse("2026-11-01T10:00:00.000Z");
const daysAfter = (baseMs, days) =>
  new Date(baseMs + days * 24 * 60 * 60 * 1000);

test("1. New Worker signup -> receives one Worker Welcome Email (and never duplicates)", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-worker-1",
      workerId: "worker-1",
      role: "worker",
      email: "alex@worker.test",
      fullName: "Alex Doyle",
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const first = await executeWorkerWelcomeEmail(
    {
      userId: "user-worker-1",
      email: "alex@worker.test",
      fullName: "Alex Doyle",
      siteUrl: "https://shiftsupport.app",
      now: new Date(BASE_TIME),
    },
    deps,
  );

  assert.equal(first.ok, true);
  assert.equal(first.status, "sent");
  assert.equal(mail.sentMessages.length, 1);
  const msg = mail.sentMessages[0];
  assert.equal(msg.to, "alex@worker.test");
  assert.equal(msg.subject, "Welcome to ShiftSupport!");
  assert.match(msg.text, /Welcome to ShiftSupport! 🎉/);
  assert.match(msg.text, /Your ShiftSupport account has been created successfully\./);
  assert.match(
    msg.text,
    /There’s just one more step before you can start accepting shifts\. You’ll receive a separate invitation from ADP to complete your employee onboarding, including the information needed to set you up for payroll\./,
  );
  assert.match(
    msg.text,
    /Please complete your ADP onboarding as soon as you receive the invitation\./,
  );
  assert.match(
    msg.text,
    /Once your onboarding is complete, you’ll be ready to start picking up available shifts!/,
  );
  assert.match(msg.text, /Kind regards,\s+Rudi van Boven\s+Founder ShiftSupport/);
  assert.ok(msg.html.includes("https://shiftsupport.app/worker/dashboard"));
  assert.ok(msg.html.includes("https://shiftsupport.app/images/logobalck.png"));

  // Second call for the same worker must be blocked as a duplicate
  const second = await executeWorkerWelcomeEmail(
    {
      userId: "user-worker-1",
      email: "alex@worker.test",
      fullName: "Alex Doyle",
      siteUrl: "https://shiftsupport.app",
      now: new Date(BASE_TIME + 5000),
    },
    deps,
  );

  assert.equal(second.ok, true);
  assert.equal(second.status, "duplicate");
  assert.equal(mail.sentMessages.length, 1);
});

test("2. New Retailer signup -> receives one Retailer Welcome Email (and never duplicates)", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-retailer-1",
      storeId: "store-1",
      storeName: "Verhoeven Grocers",
      role: "retailer",
      email: "sam@verhoeven.test",
      fullName: "Sam Verhoeven",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const first = await executeRetailerWelcomeEmail(
    {
      userId: "user-retailer-1",
      storeId: "store-1",
      email: "sam@verhoeven.test",
      fullName: "Sam Verhoeven",
      storeName: "Verhoeven Grocers",
      siteUrl: "https://shiftsupport.app",
      now: new Date(BASE_TIME),
    },
    deps,
  );

  assert.equal(first.ok, true);
  assert.equal(first.status, "sent");
  assert.equal(mail.sentMessages.length, 1);
  assert.equal(
    store.getSchedule("store-1")?.nextReminderDueAt,
    new Date(BASE_TIME + RETAILER_REMINDER_INTERVAL_MS).toISOString(),
  );

  const msg = mail.sentMessages[0];
  assert.equal(msg.to, "sam@verhoeven.test");
  assert.equal(msg.subject, "Welcome to ShiftSupport!");
  assert.match(msg.text, /Welcome to ShiftSupport! 🎉/);
  assert.match(msg.text, /Your retailer account is ready\./);
  assert.match(
    msg.text,
    /Need an extra pair of hands\? Post your first shift and let local workers know when and where you need support\./,
  );
  assert.match(
    msg.text,
    /Simply add the date, time, location, role, and shift details, and ShiftSupport will take it from there\./,
  );
  assert.match(
    msg.text,
    /Thank you and Kind regards,\s+Rudi van Boven\s+Founder ShiftSupport/,
  );
  assert.ok(msg.html.includes("https://shiftsupport.app/retailer/shifts/new"));

  // Second attempt for the same retailer must be prevented
  const second = await executeRetailerWelcomeEmail(
    {
      userId: "user-retailer-1",
      storeId: "store-1",
      email: "sam@verhoeven.test",
      fullName: "Sam Verhoeven",
      siteUrl: "https://shiftsupport.app",
      now: new Date(BASE_TIME + 5000),
    },
    deps,
  );

  assert.equal(second.ok, true);
  assert.equal(second.status, "duplicate");
  assert.equal(mail.sentMessages.length, 1);
});

test("3 & 4. Role isolation: Worker never receives Retailer emails, and Retailer never receives Worker emails", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-worker-only",
      workerId: "worker-only",
      role: "worker",
      email: "worker@shiftsupport.test",
      fullName: "Taylor Worker",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
    {
      userId: "user-retailer-only",
      storeId: "store-only",
      role: "retailer",
      email: "retailer@shiftsupport.test",
      fullName: "Jordan Retailer",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  // Attempt to send Retailer Welcome Email to a Worker
  const retailerEmailToWorker = await executeRetailerWelcomeEmail(
    {
      userId: "user-worker-only",
      email: "worker@shiftsupport.test",
      fullName: "Taylor Worker",
      now: new Date(BASE_TIME),
    },
    deps,
  );
  assert.equal(retailerEmailToWorker.ok, false);
  assert.equal(retailerEmailToWorker.status, "skipped");
  assert.equal(retailerEmailToWorker.reason, "not_retailer");
  assert.equal(mail.sentMessages.length, 0);

  // Attempt to send Worker Welcome Email to a Retailer
  const workerEmailToRetailer = await executeWorkerWelcomeEmail(
    {
      userId: "user-retailer-only",
      email: "retailer@shiftsupport.test",
      fullName: "Jordan Retailer",
      now: new Date(BASE_TIME),
    },
    deps,
  );
  assert.equal(workerEmailToRetailer.ok, false);
  assert.equal(workerEmailToRetailer.status, "skipped");
  assert.equal(workerEmailToRetailer.reason, "not_worker");
  assert.equal(mail.sentMessages.length, 0);

  // Run the 14-day reminder job at Day 15: Worker must never receive a reminder
  const reminderRun = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 15), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(reminderRun.sent, 1);
  assert.equal(mail.sentMessages.length, 1);
  assert.equal(mail.sentMessages[0].to, "retailer@shiftsupport.test");
});

test("5 & 6. Retailer receives first reminder after 14 days and subsequent reminders at 14-day intervals", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-retailer-interval",
      storeId: "store-interval",
      role: "retailer",
      email: "sam@store.test",
      fullName: "Sam Verhoeven",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  // Day 0, Day 7, Day 13.9 -> not due yet
  for (const day of [0, 7, 13.9]) {
    const res = await executeRetailerReminderJob(
      { now: daysAfter(BASE_TIME, day), siteUrl: "https://shiftsupport.app" },
      deps,
    );
    assert.equal(res.sent, 0);
    assert.equal(res.notDue, 1);
  }
  assert.equal(mail.sentMessages.length, 0);

  // Day 14 -> First reminder sent
  const day14 = daysAfter(BASE_TIME, 14);
  const firstRun = await executeRetailerReminderJob(
    { now: day14, siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(firstRun.sent, 1);
  assert.equal(mail.sentMessages.length, 1);
  assert.equal(mail.sentMessages[0].subject, "Ready to post your first shift?");
  assert.match(mail.sentMessages[0].text, /^Hi Sam,/);
  assert.match(
    mail.sentMessages[0].text,
    /Just a quick reminder that your ShiftSupport account is ready whenever you need extra help\./,
  );
  assert.match(
    mail.sentMessages[0].text,
    /Whether it’s a call-out, busy period, weekend rush, or just a few extra hours of coverage, simply post a shift and let ShiftSupport help you fill the gap\./,
  );
  assert.match(mail.sentMessages[0].text, /Post your first shift today\./);
  assert.match(mail.sentMessages[0].text, /Best,\s+Rudi van Boven\s+ShiftSupport/);

  // Day 20 and Day 27 -> Not due for second reminder yet
  for (const day of [20, 27]) {
    const res = await executeRetailerReminderJob(
      { now: daysAfter(BASE_TIME, day), siteUrl: "https://shiftsupport.app" },
      deps,
    );
    assert.equal(res.sent, 0);
    assert.equal(res.notDue, 1);
  }
  assert.equal(mail.sentMessages.length, 1);

  // Day 28 (14 days after first reminder) -> Second reminder sent
  const secondRun = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 28), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(secondRun.sent, 1);
  assert.equal(mail.sentMessages.length, 2);

  // Day 42 (14 days after second reminder) -> Third reminder sent
  const thirdRun = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 42), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(thirdRun.sent, 1);
  assert.equal(mail.sentMessages.length, 3);
});

test("Existing retailer rollout reset preserves history and prevents catch-up sends", async () => {
  const rollout = new Date("2026-11-18T12:00:00.000Z");
  const newDue = new Date(rollout.getTime() + RETAILER_REMINDER_INTERVAL_MS).toISOString();
  const legacy = [
    { registeredAt: "2026-01-01T00:00:00.000Z", nextReminderDueAt: "2026-02-01T00:00:00.000Z", remindersSentCount: 0, lastReminderSentAt: null, firstShiftPostedAt: null, stoppedAt: null },
    { registeredAt: "2026-11-01T00:00:00.000Z", nextReminderDueAt: "2026-11-25T00:00:00.000Z", remindersSentCount: 2, lastReminderSentAt: "2026-11-11T00:00:00.000Z", firstShiftPostedAt: null, stoppedAt: null },
    { registeredAt: "2026-01-01T00:00:00.000Z", nextReminderDueAt: "2026-02-01T00:00:00.000Z", remindersSentCount: 1, lastReminderSentAt: "2026-01-15T00:00:00.000Z", firstShiftPostedAt: "2026-02-01T00:00:00.000Z", stoppedAt: "2026-02-01T00:00:00.000Z" },
    { registeredAt: "2026-01-01T00:00:00.000Z", nextReminderDueAt: "2026-02-01T00:00:00.000Z", remindersSentCount: 1, lastReminderSentAt: "2026-01-15T00:00:00.000Z", firstShiftPostedAt: null, stoppedAt: "2026-02-01T00:00:00.000Z" },
  ];
  const reset = legacy.map((schedule) =>
    schedule.firstShiftPostedAt === null && schedule.stoppedAt === null
      ? { ...schedule, nextReminderDueAt: newDue }
      : { ...schedule },
  );

  // Old overdue and near-future due dates both move to rollout + 14 days.
  assert.equal(reset[0].nextReminderDueAt, newDue);
  assert.equal(reset[1].nextReminderDueAt, newDue);
  // Signup/reminder history stays intact; posted/stopped schedules are untouched.
  assert.equal(reset[1].registeredAt, legacy[1].registeredAt);
  assert.equal(reset[1].remindersSentCount, 2);
  assert.equal(reset[1].lastReminderSentAt, legacy[1].lastReminderSentAt);
  assert.equal(reset[2].nextReminderDueAt, legacy[2].nextReminderDueAt);
  assert.equal(reset[3].nextReminderDueAt, legacy[3].nextReminderDueAt);

  const store = createInMemoryWorkflowRepository([
    {
      userId: "legacy-retailer",
      storeId: "legacy-store",
      role: "retailer",
      email: "legacy@store.test",
      fullName: "Legacy Retailer",
      registeredAt: legacy[0].registeredAt,
      nextReminderDueAt: newDue,
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const beforeNewDue = await executeRetailerReminderJob(
    { now: new Date(rollout.getTime() + RETAILER_REMINDER_INTERVAL_MS - 1), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(beforeNewDue.sent, 0);
  assert.equal(beforeNewDue.notDue, 1);
  assert.equal(mail.sentMessages.length, 0);

  const atNewDue = await executeRetailerReminderJob(
    { now: new Date(newDue), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(atNewDue.sent, 1);
  assert.equal(mail.sentMessages.length, 1);
});

test("7. Retailer posts their first shift -> all future reminders stop immediately", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "retailer-early-poster",
      storeId: "store-early",
      role: "retailer",
      email: "early@store.test",
      fullName: "Eva Early",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
    {
      userId: "retailer-later-poster",
      storeId: "store-later",
      role: "retailer",
      email: "later@store.test",
      fullName: "Liam Later",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  // Store 1 posts its first shift on Day 3 (before any reminder is due)
  store.postShift("store-early", daysAfter(BASE_TIME, 3).toISOString());

  // At Day 14: only Store 2 receives Reminder #1; Store 1 is stopped
  const runDay14 = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 14), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(runDay14.sent, 1);
  assert.equal(runDay14.stopped, 1);
  assert.equal(mail.sentMessages.length, 1);
  assert.equal(mail.sentMessages[0].to, "later@store.test");

  // Store 2 posts its first shift on Day 18 (after Reminder #1)
  store.postShift("store-later", daysAfter(BASE_TIME, 18).toISOString());

  // At Day 28 and Day 42: neither store receives any further reminders
  const runDay28 = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 28), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(runDay28.sent, 0);
  assert.equal(runDay28.stopped, 2);

  const runDay42 = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 42), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(runDay42.sent, 0);
  assert.equal(runDay42.stopped, 2);
  assert.equal(mail.sentMessages.length, 1);
});

test("8. Running the scheduled process multiple times does not produce duplicate emails", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "retailer-dup-check",
      storeId: "store-dup-check",
      role: "retailer",
      email: "dup@store.test",
      fullName: "Nina Retailer",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const day14 = daysAfter(BASE_TIME, 14);

  // Run the job 4 times on Day 14 (including concurrent execution)
  const [run1, run2] = await Promise.all([
    executeRetailerReminderJob({ now: day14 }, deps),
    executeRetailerReminderJob({ now: day14 }, deps),
  ]);
  const run3 = await executeRetailerReminderJob(
    { now: new Date(day14.getTime() + 60_000) },
    deps,
  );

  assert.equal(run1.sent + run2.sent + run3.sent, 1);
  assert.equal(mail.sentMessages.length, 1);
});

test("9. Failed email delivery is logged and handled safely, and retries succeed on recovery", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "retailer-retry",
      storeId: "store-retry",
      role: "retailer",
      email: "retry@store.test",
      fullName: "Rosa Retry",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment({ shouldFail: true });
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const day14 = daysAfter(BASE_TIME, 14);

  // First run at Day 14 fails because provider is down
  const failedRun = await executeRetailerReminderJob({ now: day14 }, deps);
  assert.equal(failedRun.sent, 0);
  assert.equal(failedRun.failed, 1);
  assert.equal(failedRun.errors.length, 1);
  assert.match(failedRun.errors[0].error, /Simulated SMTP\/API provider outage/);

  const deliveriesAfterFail = store.getDeliveries();
  assert.equal(deliveriesAfterFail.length, 1);
  assert.equal(deliveriesAfterFail[0].status, "failed");
  assert.equal(deliveriesAfterFail[0].attemptCount, 1);
  assert.equal(store.getSchedule("store-retry")?.remindersSentCount, 0);

  // Provider recovers 10 minutes later -> retry succeeds and sends Reminder #1
  mail.setShouldFail(false);
  const recoveryRun = await executeRetailerReminderJob(
    { now: new Date(day14.getTime() + 10 * 60 * 1000) },
    deps,
  );
  assert.equal(recoveryRun.sent, 1);
  assert.equal(recoveryRun.failed, 0);
  assert.equal(mail.sentMessages.length, 1);

  const deliveriesAfterRecovery = store.getDeliveries();
  assert.equal(deliveriesAfterRecovery.length, 1);
  assert.equal(deliveriesAfterRecovery[0].status, "sent");
  assert.equal(deliveriesAfterRecovery[0].attemptCount, 2);
  assert.equal(store.getSchedule("store-retry")?.remindersSentCount, 1);
});

test("10. Missing or blank first name uses clean fallback ('Hi there,') without breaking delivery", async () => {
  assert.equal(resolveGreetingFirstName(null), "there");
  assert.equal(resolveGreetingFirstName(undefined), "there");
  assert.equal(resolveGreetingFirstName(""), "there");
  assert.equal(resolveGreetingFirstName("   "), "there");
  assert.equal(resolveGreetingFirstName("owner@store.com"), "there");
  assert.equal(resolveGreetingFirstName("  Sam   Verhoeven "), "Sam");

  const store = createInMemoryWorkflowRepository([
    {
      userId: "retailer-no-name",
      storeId: "store-no-name",
      role: "retailer",
      email: "noname@store.test",
      fullName: "   ",
      registeredAt: new Date(BASE_TIME).toISOString(),
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };

  const run = await executeRetailerReminderJob(
    { now: daysAfter(BASE_TIME, 14), siteUrl: "https://shiftsupport.app" },
    deps,
  );
  assert.equal(run.sent, 1);
  assert.equal(mail.sentMessages.length, 1);
  assert.match(mail.sentMessages[0].text, /^Hi there,/);
  assert.ok(!mail.sentMessages[0].text.includes("[First Name]"));
  assert.ok(!mail.sentMessages[0].html.includes("[First Name]"));
  assert.ok(mail.sentMessages[0].html.includes("Hi there,"));
});

test("11. Resend adapter sends HTML, plain-text, and Idempotency-Key header correctly", async () => {
  const requests = [];
  const adapter = createResendProvider({
    apiKey: "re_test_123456",
    apiUrl: "https://api.resend.com/emails",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ id: "re_msg_999" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const rendered = buildRetailerWelcomeEmail({ siteUrl: "https://shiftsupport.app" });
  const result = await adapter.send({
    from: "ShiftSupport <noreply@shiftsupport.com>",
    to: "owner@store.test",
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    headers: { "Idempotency-Key": "retailer_welcome:user-1" },
  });

  assert.equal(result.providerMessageId, "re_msg_999");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://api.resend.com/emails");
  assert.equal(requests[0].init.headers.Authorization, "Bearer re_test_123456");
  assert.equal(
    requests[0].init.headers["Idempotency-Key"],
    "retailer_welcome:user-1",
  );

  const payload = JSON.parse(requests[0].init.body);
  assert.deepEqual(payload.to, ["owner@store.test"]);
  assert.equal(payload.subject, "Welcome to ShiftSupport!");
  assert.ok(payload.text.includes("Your retailer account is ready."));
  assert.ok(payload.html.includes("<!DOCTYPE html>"));
});

test("12. Source integration: auth signup, shift creation, cron route, and SQL migration guards", async () => {
  const [authAction, shiftsAction, cronRoute, vercelConfig, migrationSql, rolloutMigration, serverCode] =
    await Promise.all([
      readFile(new URL("../app/actions/auth.ts", import.meta.url), "utf8"),
      readFile(new URL("../app/actions/shifts.ts", import.meta.url), "utf8"),
      readFile(
        new URL(
          "../app/api/cron/retailer-reminders/route.ts",
          import.meta.url,
        ),
        "utf8",
      ),
      readFile(new URL("../vercel.json", import.meta.url), "utf8"),
      readFile(
        new URL(
          "../supabase/migrations/0016_automated_email_workflows.sql",
          import.meta.url,
        ),
        "utf8",
      ),
      readFile(
        new URL("../supabase/migrations/0017_reset_retailer_reminder_rollout.sql", import.meta.url),
        "utf8",
      ),
      readFile(new URL("../lib/email/server.ts", import.meta.url), "utf8"),
    ]);

  // Welcome emails are called only after provisionWorker / provisionRetailer succeed
  assert.match(
    authAction,
    /await provisionWorker\(\{[\s\S]*?\}\)[\s\S]*?await sendWorkerWelcomeEmail\(/,
  );
  assert.match(
    authAction,
    /await provisionRetailer\(\{[\s\S]*?\}\)[\s\S]*?await sendRetailerWelcomeEmail\(/,
  );

  // Shifts action stops reminders when first shift is created (awaited before redirect)
  assert.match(shiftsAction, /await markRetailerFirstShiftPosted\(resolved\.storeId\)/);
  assert.doesNotMatch(shiftsAction, /void markRetailerFirstShiftPosted/);

  // Auth action logs result.error ?? result.reason ?? "unknown error"
  assert.match(
    authAction,
    /result\.error \?\? result\.reason \?\? "unknown error"/,
  );

  // Cron route enforces CRON_SECRET and calls runRetailerReminderJob
  assert.match(cronRoute, /process\.env\.CRON_SECRET/);
  assert.match(cronRoute, /timingSafeEqual/);
  assert.match(cronRoute, /runRetailerReminderJob/);

  // Vercel Cron is configured for /api/cron/retailer-reminders
  const parsedVercel = JSON.parse(vercelConfig);
  assert.equal(parsedVercel.crons?.[0]?.path, "/api/cron/retailer-reminders");

  // Migration 0016 enforces RLS, idempotency unique index, and shift insert trigger
  assert.match(
    migrationSql,
    /create unique index if not exists email_workflow_deliveries_idempotency_key/i,
  );
  assert.match(
    migrationSql,
    /create trigger shifts_stop_retailer_reminders[\s\S]*?after insert on public\.shifts/i,
  );
  assert.match(migrationSql, /if new\.role is distinct from 'owner' then/i);
  assert.match(migrationSql, /and su_inner\.role = 'owner'/i);
  assert.match(serverCode, /RETAILER_REMINDERS_ENABLED\?\.trim\(\)\.toLowerCase\(\) !== "true"/);
  assert.doesNotMatch(serverCode, /select\("id,store_id,auth_user_id,email,role,created_at"\)/);
  assert.match(rolloutMigration, /v_rollout_timestamp \+ interval '14 days'/i);
  assert.match(rolloutMigration, /first_shift_posted_at is null\s+and stopped_at is null/i);
  assert.match(rolloutMigration, /on conflict \(marker\) do nothing/i);
  assert.match(rolloutMigration, /set next_reminder_due_at =/i);
  assert.doesNotMatch(rolloutMigration, /set\s+(registered_at|reminders_sent_count|last_reminder_sent_at)\s*=/i);
  assert.match(
    migrationSql,
    /alter table public\.email_workflow_deliveries enable row level security/i,
  );
  assert.match(
    migrationSql,
    /alter table public\.retailer_onboarding_reminders enable row level security/i,
  );
});

test("13. Production email URL resolution never uses localhost and Super Admin Communications includes all email workflows", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  const prevVercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL;

  try {
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000";
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;

    // Even if NEXT_PUBLIC_SITE_URL or siteUrl param is localhost in production, it resolves to https://shiftsupport.net
    assert.equal(normaliseSiteUrl("http://localhost:3000"), "https://shiftsupport.net");
    assert.equal(normaliseSiteUrl(null), "https://shiftsupport.net");

    const workerWelcome = buildWorkerWelcomeEmail({ siteUrl: "http://localhost:3000" });
    assert.ok(!workerWelcome.html.includes("localhost"));
    assert.ok(!workerWelcome.text.includes("localhost"));
    assert.ok(workerWelcome.html.includes("https://shiftsupport.net/worker/dashboard"));

    const retailerWelcome = buildRetailerWelcomeEmail({ siteUrl: "http://localhost:3000" });
    assert.ok(!retailerWelcome.html.includes("localhost"));
    assert.ok(!retailerWelcome.text.includes("localhost"));
    assert.ok(retailerWelcome.html.includes("https://shiftsupport.net/retailer/shifts/new"));

    const reminderEmail = buildRetailerReminderEmail({
      fullName: "Sam Verhoeven",
      siteUrl: "http://localhost:3000",
    });
    assert.ok(!reminderEmail.html.includes("localhost"));
    assert.ok(!reminderEmail.text.includes("localhost"));
    assert.ok(reminderEmail.html.includes("https://shiftsupport.net/retailer/shifts/new"));
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prevSiteUrl;
    if (prevVercelProd === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevVercelProd;
  }

  const [commsPage, siteHelper] = await Promise.all([
    readFile(
      new URL(
        "../app/super-admin/(console)/communications/page.tsx",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("../lib/site.ts", import.meta.url), "utf8"),
  ]);

  assert.match(commsPage, /from\("email_workflow_deliveries"\)/);
  assert.match(commsPage, /from\("retailer_invoice_email_logs"\)/);
  assert.match(commsPage, /Worker Welcome Email/);
  assert.match(commsPage, /Retailer Welcome Email/);
  assert.match(commsPage, /14-Day Retailer Reminder/);
  assert.match(commsPage, /Retailer Invoice Email/);
  assert.match(commsPage, /Admin Notification — New Worker/);
  assert.match(commsPage, /Admin Notification — New Retailer/);
  assert.match(siteHelper, /isLocalhostOrigin/);
  assert.match(siteHelper, /PRODUCTION_SITE_URL_FALLBACK/);
});

test("14. Admin signup notification recipient config supports env override, deduplication, and clear permanent/temporary defaults", () => {
  const prevEnv = process.env.ADMIN_SIGNUP_NOTIFICATION_EMAILS;
  try {
    assert.equal(PERMANENT_ADMIN_SIGNUP_NOTIFICATION_EMAIL, "rudi.van.boven@gmail.com");
    assert.equal(TEMPORARY_ADMIN_SIGNUP_NOTIFICATION_EMAIL, "webflowdevolper@gmail.com");
    assert.deepEqual(DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS, [
      "rudi.van.boven@gmail.com",
      "webflowdevolper@gmail.com",
    ]);

    // Default when env is unset
    delete process.env.ADMIN_SIGNUP_NOTIFICATION_EMAILS;
    assert.deepEqual(resolveAdminSignupNotificationRecipients(), [
      "rudi.van.boven@gmail.com",
      "webflowdevolper@gmail.com",
    ]);

    // Env var override with mixed case, whitespace, duplicates, and invalid entries
    process.env.ADMIN_SIGNUP_NOTIFICATION_EMAILS =
      " Rudi.Van.Boven@gmail.com , webflowdevolper@gmail.com ; RUDI.VAN.BOVEN@gmail.com, not-an-email ";
    assert.deepEqual(resolveAdminSignupNotificationRecipients(), [
      "rudi.van.boven@gmail.com",
      "webflowdevolper@gmail.com",
    ]);

    // Explicit argument overrides env var (for controlled test recipient)
    assert.deepEqual(
      resolveAdminSignupNotificationRecipients(["webflowdevolper@gmail.com"]),
      ["webflowdevolper@gmail.com"],
    );
  } finally {
    if (prevEnv === undefined) delete process.env.ADMIN_SIGNUP_NOTIFICATION_EMAILS;
    else process.env.ADMIN_SIGNUP_NOTIFICATION_EMAILS = prevEnv;
  }
});

test("15. New Worker signup sends separate admin notification emails to both recipients, logs per-recipient status, and prevents duplicates", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-worker-notify-1",
      workerId: "worker-notify-1",
      role: "worker",
      email: "jamie.worker@example.test",
      fullName: "Jamie Rivera",
    },
  ]);
  const mail = createMockEmailEnvironment();
  const deps = { repo: store.repo, getEmailProvider: mail.getEmailProvider };
  const signedUpAt = new Date("2026-12-20T20:15:00.000Z");

  const result = await executeAdminWorkerSignupNotification(
    {
      userId: "user-worker-notify-1",
      email: "jamie.worker@example.test",
      fullName: "Jamie Rivera",
      signedUpAt,
      siteUrl: "https://shiftsupport.net",
      recipients: DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
      now: signedUpAt,
    },
    deps,
  );

  assert.equal(result.ok, true);
  assert.equal(result.sentCount, 2);
  assert.equal(result.duplicateCount, 0);
  assert.equal(result.failedCount, 0);
  assert.equal(mail.sentMessages.length, 2);

  assert.deepEqual(
    mail.sentMessages.map((m) => m.to),
    ["rudi.van.boven@gmail.com", "webflowdevolper@gmail.com"],
  );

  for (const msg of mail.sentMessages) {
    assert.equal(msg.subject, "New Worker Registration – ShiftSupport");
    assert.ok(msg.text.includes("Account Type: Worker"));
    assert.ok(msg.text.includes("Name: Jamie Rivera"));
    assert.ok(msg.text.includes("Email: jamie.worker@example.test"));
    assert.ok(msg.text.includes("2026-12-20T20:15:00.000Z"));
    assert.ok(msg.text.includes("https://shiftsupport.net/super-admin/workers/worker-notify-1"));
    assert.ok(msg.html.includes("Jamie Rivera"));
    assert.ok(msg.html.includes("jamie.worker@example.test"));
    assert.ok(msg.html.includes("https://shiftsupport.net/super-admin/workers/worker-notify-1"));
    assert.ok(!/password|token|otp|secret/i.test(msg.text));
  }

  // Distinct idempotency keys & separate delivery records per recipient
  const deliveries = store.getDeliveries();
  assert.equal(deliveries.length, 2);
  assert.equal(
    deliveries[0].idempotencyKey,
    adminWorkerSignupNotificationIdempotencyKey("user-worker-notify-1", "rudi.van.boven@gmail.com"),
  );
  assert.equal(
    deliveries[1].idempotencyKey,
    adminWorkerSignupNotificationIdempotencyKey("user-worker-notify-1", "webflowdevolper@gmail.com"),
  );
  assert.ok(deliveries.every((d) => d.status === "sent" && d.recipientRole === "admin"));

  // Re-running for the same signup must prevent duplicates for both recipients
  const second = await executeAdminWorkerSignupNotification(
    {
      userId: "user-worker-notify-1",
      email: "jamie.worker@example.test",
      fullName: "Jamie Rivera",
      signedUpAt,
      siteUrl: "https://shiftsupport.net",
      recipients: DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
      now: new Date(signedUpAt.getTime() + 5000),
    },
    deps,
  );
  assert.equal(second.ok, true);
  assert.equal(second.sentCount, 0);
  assert.equal(second.duplicateCount, 2);
  assert.equal(mail.sentMessages.length, 2);
});

test("16. New Retailer signup sends separate admin notification emails to both recipients, enforces role isolation, and retries only failed recipients", async () => {
  const store = createInMemoryWorkflowRepository([
    {
      userId: "user-retailer-notify-1",
      storeId: "store-notify-1",
      storeName: "Oakridge Market",
      role: "retailer",
      email: "owner@oakridge.test",
      fullName: "Morgan Lee",
      registeredAt: "2026-12-20T20:20:00.000Z",
    },
    {
      userId: "user-worker-isolation",
      workerId: "worker-iso-1",
      role: "worker",
      email: "worker@iso.test",
      fullName: "Casey Worker",
    },
  ]);

  // Simulate partial outage: fail only on the 2nd recipient first, then recover on retry
  const sentMessages = [];
  let failSecond = true;
  const provider = {
    id: "mock_resend",
    async send(message) {
      if (failSecond && message.to === "webflowdevolper@gmail.com") {
        throw new Error("Resend 503 temporary error");
      }
      const id = `re_ret_${sentMessages.length + 1}`;
      sentMessages.push({ ...message, providerMessageId: id });
      return { providerMessageId: id };
    },
  };
  const deps = {
    repo: store.repo,
    getEmailProvider: () => ({
      configured: true,
      provider,
      from: "ShiftSupport <noreply@shiftsupport.net>",
    }),
  };

  // Role isolation: Worker account cannot trigger Retailer admin notification
  const wrongRole = await executeAdminRetailerSignupNotification(
    {
      userId: "user-worker-isolation",
      email: "worker@iso.test",
      recipients: DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
    },
    deps,
  );
  assert.equal(wrongRole.ok, false);
  assert.equal(wrongRole.reason, "not_retailer");
  assert.equal(sentMessages.length, 0);

  // First attempt: Rudi succeeds, Ayush fails — both logged separately
  const first = await executeAdminRetailerSignupNotification(
    {
      userId: "user-retailer-notify-1",
      storeId: "store-notify-1",
      email: "owner@oakridge.test",
      fullName: "Morgan Lee",
      storeName: "Oakridge Market",
      signedUpAt: "2026-12-20T20:20:00.000Z",
      siteUrl: "https://shiftsupport.net",
      recipients: DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
      now: new Date("2026-12-20T20:20:00.000Z"),
    },
    deps,
  );

  assert.equal(first.ok, false);
  assert.equal(first.sentCount, 1);
  assert.equal(first.failedCount, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, "rudi.van.boven@gmail.com");
  assert.equal(sentMessages[0].subject, "New Retailer Registration – ShiftSupport");
  assert.ok(sentMessages[0].text.includes("Account Type: Retailer"));
  assert.ok(sentMessages[0].text.includes("Name: Morgan Lee"));
  assert.ok(sentMessages[0].text.includes("Store: Oakridge Market"));
  assert.ok(sentMessages[0].text.includes("Email: owner@oakridge.test"));
  assert.ok(sentMessages[0].text.includes("https://shiftsupport.net/super-admin/retailers/store-notify-1"));

  const failedDelivery = store
    .getDeliveries()
    .find((d) => d.recipientEmail === "webflowdevolper@gmail.com");
  assert.equal(failedDelivery?.status, "failed");
  assert.match(failedDelivery?.lastError ?? "", /Resend 503 temporary error/);

  // Retry after recovery: Rudi is skipped as duplicate, ONLY Ayush is retried and sent
  failSecond = false;
  const retry = await executeAdminRetailerSignupNotification(
    {
      userId: "user-retailer-notify-1",
      storeId: "store-notify-1",
      email: "owner@oakridge.test",
      fullName: "Morgan Lee",
      storeName: "Oakridge Market",
      signedUpAt: "2026-12-20T20:20:00.000Z",
      siteUrl: "https://shiftsupport.net",
      recipients: DEFAULT_ADMIN_SIGNUP_NOTIFICATION_EMAILS,
      now: new Date("2026-12-20T20:21:00.000Z"),
    },
    deps,
  );

  assert.equal(retry.ok, true);
  assert.equal(retry.duplicateCount, 1);
  assert.equal(retry.sentCount, 1);
  assert.equal(retry.failedCount, 0);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].to, "webflowdevolper@gmail.com");
  assert.equal(
    retry.deliveries[1].idempotencyKey,
    adminRetailerSignupNotificationIdempotencyKey("user-retailer-notify-1", "webflowdevolper@gmail.com"),
  );
});

test("17. Source integration: signup actions trigger admin notifications only after provisioning (never on login) and migration 0021 guards schema", async () => {
  const [authAction, migration0021] = await Promise.all([
    readFile(new URL("../app/actions/auth.ts", import.meta.url), "utf8"),
    readFile(
      new URL("../supabase/migrations/0021_admin_signup_notifications.sql", import.meta.url),
      "utf8",
    ),
  ]);

  // Triggered only after provisionWorker / provisionRetailer and welcome emails
  assert.match(
    authAction,
    /await provisionWorker\([\s\S]*?await sendWorkerWelcomeEmail\([\s\S]*?await sendAdminWorkerSignupNotification\(/,
  );
  assert.match(
    authAction,
    /await provisionRetailer\([\s\S]*?await sendRetailerWelcomeEmail\([\s\S]*?await sendAdminRetailerSignupNotification\(/,
  );

  // Never triggered inside signIn()
  const signInBody = authAction.slice(authAction.indexOf("async function signIn("));
  assert.doesNotMatch(signInBody, /sendAdminWorkerSignupNotification|sendAdminRetailerSignupNotification/);

  // Templates never leak localhost in production
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const wEmail = buildAdminWorkerSignupNotificationEmail({
      fullName: "Test Worker",
      email: "w@example.test",
      workerId: "w-1",
      siteUrl: "http://localhost:3000",
    });
    const rEmail = buildAdminRetailerSignupNotificationEmail({
      fullName: "Test Retailer",
      storeName: "Test Store",
      email: "r@example.test",
      storeId: "s-1",
      siteUrl: "http://localhost:3000",
    });
    assert.ok(wEmail.html.includes("https://shiftsupport.net/super-admin/workers/w-1"));
    assert.ok(rEmail.html.includes("https://shiftsupport.net/super-admin/retailers/s-1"));
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }

  // Migration 0021 extends email_workflow_deliveries cleanly
  assert.match(migration0021, /admin_worker_signup_notification/);
  assert.match(migration0021, /admin_retailer_signup_notification/);
  assert.match(migration0021, /email_workflow_deliveries_admin_worker_signup_sent_idx/);
  assert.match(migration0021, /email_workflow_deliveries_admin_retailer_signup_sent_idx/);
});
