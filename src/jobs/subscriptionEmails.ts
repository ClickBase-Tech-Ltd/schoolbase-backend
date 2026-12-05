import { Prisma, PrismaClient, SchoolPlan } from '@prisma/client';
import cron from 'node-cron';
import {
  getSubscriptionReminderStage,
  getUtcCalendarDaysUntilExpiry,
  isSubscriptionPastGracePeriod,
  SUBSCRIPTION_GRACE_PERIOD_DAYS,
} from '../services/subscription-billing.js';
import {
  sendSubscriptionPaymentSuccessEmail,
  sendSubscriptionExpiryWarningEmail,
} from '../services/email.js';

const prisma = new PrismaClient();
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const STALE_CLAIM_MILLISECONDS = 30 * 60 * 1000;
const FAILED_RETRY_INTERVAL_MILLISECONDS = 6 * 60 * 60 * 1000;
const MAX_RETRIES_PER_RUN = 250;
const PAID_PLANS: SchoolPlan[] = [SchoolPlan.STARTER, SchoolPlan.GROWTH, SchoolPlan.ENTERPRISE];

interface EmailCheckResult {
  checked: number;
  emailsSent: number;
  errors: string[];
}

interface ReminderSchool {
  id: string;
  name: string;
  plan: string;
  status: string;
  subscriptionExpiresAt: Date | null;
}

function formatUtcDate(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

async function claimReminder(
  input: {
    schoolId: string;
    subscriptionExpiresAt: Date;
    stage: string;
    recipientEmail: string;
  },
  now: Date,
): Promise<boolean> {
  try {
    await prisma.subscriptionReminderDelivery.create({
      data: {
        ...input,
        status: 'PROCESSING',
        claimedAt: now,
      },
    });
    return true;
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const reclaimed = await prisma.subscriptionReminderDelivery.updateMany({
    where: {
      ...input,
      OR: [
        { status: 'FAILED', claimedAt: { lt: new Date(now.getTime() - FAILED_RETRY_INTERVAL_MILLISECONDS) } },
        { status: 'PROCESSING', claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MILLISECONDS) } },
      ],
    },
    data: {
      status: 'PROCESSING',
      claimedAt: now,
      lastError: null,
    },
  });
  return reclaimed.count === 1;
}

async function sendReminder(
  input: {
    school: ReminderSchool;
    stage: string;
    recipientEmail: string;
    adminName: string;
    daysUntilExpiry: number;
  },
  now: Date,
): Promise<boolean> {
  const expiresAt = input.school.subscriptionExpiresAt;
  if (!expiresAt) return false;

  const deliveryKey = {
    schoolId: input.school.id,
    subscriptionExpiresAt: expiresAt,
    stage: input.stage,
    recipientEmail: input.recipientEmail.trim().toLowerCase(),
  };
  const claimed = await claimReminder(deliveryKey, now);
  if (!claimed) return false;

  try {
    const graceDeadline = new Date(expiresAt.getTime() + SUBSCRIPTION_GRACE_PERIOD_DAYS * DAY_IN_MILLISECONDS);
    await sendSubscriptionExpiryWarningEmail(
      input.recipientEmail,
      input.school.name,
      input.adminName,
      input.daysUntilExpiry,
      formatUtcDate(expiresAt),
      input.school.plan,
      formatUtcDate(graceDeadline),
    );
    await prisma.subscriptionReminderDelivery.updateMany({
      where: deliveryKey,
      data: { status: 'SENT', sentAt: new Date(), lastError: null },
    });
    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    await prisma.subscriptionReminderDelivery.updateMany({
      where: deliveryKey,
      data: { status: 'FAILED', claimedAt: new Date(), lastError: errorMessage.slice(0, 4000) },
    });
    throw error;
  }
}

async function retryFailedReminders(now: Date, result: EmailCheckResult): Promise<void> {
  const staleClaimBefore = new Date(now.getTime() - STALE_CLAIM_MILLISECONDS);
  const retries = await prisma.subscriptionReminderDelivery.findMany({
    where: {
      NOT: { stage: { startsWith: 'MANUAL_' } },
      OR: [
        { status: 'FAILED', claimedAt: { lt: new Date(now.getTime() - FAILED_RETRY_INTERVAL_MILLISECONDS) } },
        { status: 'PROCESSING', claimedAt: { lt: staleClaimBefore } },
      ],
    },
    include: {
      school: {
        select: { id: true, name: true, plan: true, status: true, subscriptionExpiresAt: true },
      },
    },
    orderBy: { createdAt: 'asc' },
    take: MAX_RETRIES_PER_RUN,
  });

  for (const delivery of retries) {
    const school = delivery.school;
    const expiry = school.subscriptionExpiresAt;
    if (
      school.status !== 'ACTIVE' ||
      !expiry ||
      expiry.getTime() !== delivery.subscriptionExpiresAt.getTime() ||
      !PAID_PLANS.includes(school.plan) ||
      isSubscriptionPastGracePeriod(expiry, now)
    ) {
      await prisma.subscriptionReminderDelivery.updateMany({
        where: { id: delivery.id, status: delivery.status, claimedAt: delivery.claimedAt },
        data: { status: 'SUPERSEDED', lastError: null },
      });
      continue;
    }

    const daysUntilExpiry = getUtcCalendarDaysUntilExpiry(expiry, now);
    try {
      if (await sendReminder({
        school,
        stage: delivery.stage,
        recipientEmail: delivery.recipientEmail,
        adminName: 'School administrator',
        daysUntilExpiry,
      }, now)) {
        result.emailsSent++;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      result.errors.push(`Failed to retry subscription reminder for ${school.name} (${delivery.recipientEmail}): ${errorMessage}`);
      console.error('[SubscriptionEmails] Failed to retry subscription reminder:', error);
    }
  }
}

/**
 * Sends 14-, 7-, 3-, 1-day and expiry-day reminders, plus a warning 24 hours before suspension.
 */
export async function checkAndSendSubscriptionExpiryEmails(): Promise<EmailCheckResult> {
  const result: EmailCheckResult = { checked: 0, emailsSent: 0, errors: [] };
  const now = new Date();

  try {
    console.log(`[SubscriptionEmails] Starting expiry email check at ${now.toISOString()}`);
    await retryFailedReminders(now, result);

    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const reminderWindowStart = new Date(todayUtc - 2 * DAY_IN_MILLISECONDS);
    const reminderWindowEnd = new Date(todayUtc + 15 * DAY_IN_MILLISECONDS);
    const schools = await prisma.school.findMany({
      where: {
        status: 'ACTIVE',
        plan: { in: PAID_PLANS },
        subscriptionExpiresAt: { gte: reminderWindowStart, lt: reminderWindowEnd },
      },
      select: {
        id: true,
        name: true,
        plan: true,
        status: true,
        subscriptionExpiresAt: true,
        users: {
          where: { role: 'SCHOOL_ADMIN', isActive: true },
          select: { email: true, name: true },
        },
      },
    });

    for (const school of schools) {
      const expiry = school.subscriptionExpiresAt;
      if (!expiry) continue;
      const dueReminder = getSubscriptionReminderStage(expiry, now);
      if (!dueReminder) continue;

      result.checked++;
      if (school.users.length === 0) {
        result.errors.push(`No active school administrator email is available for ${school.name}.`);
        continue;
      }

      for (const admin of school.users) {
        try {
          if (await sendReminder({
            school,
            stage: dueReminder.stage,
            recipientEmail: admin.email,
            adminName: admin.name,
            daysUntilExpiry: dueReminder.daysUntilExpiry,
          }, now)) {
            result.emailsSent++;
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          result.errors.push(`Failed to send subscription reminder to ${school.name} (${admin.email}): ${errorMessage}`);
          console.error('[SubscriptionEmails] Failed to send subscription reminder:', error);
        }
      }
    }

    console.log(
      `[SubscriptionEmails] Job completed: ${result.emailsSent} emails sent, ${result.errors.length} errors`,
    );
    return result;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    result.errors.push(`Job failed: ${errorMessage}`);
    console.error('[SubscriptionEmails] Job error:', error);
    return result;
  }
}

/**
 * Initialize the subscription email check job.
 * Runs hourly so the final grace-period warning is sent close to its deadline.
 */
export function initializeSubscriptionEmailJob() {
  try {
    const task = cron.schedule('0 * * * *', async () => {
      console.log('[SubscriptionEmails] Cron job triggered');
      await checkAndSendSubscriptionExpiryEmails();
    });

    console.log('✓ Subscription email job initialized (runs hourly)');
    return task;
  } catch (error) {
    console.error('✗ Failed to initialize subscription email job:', error);
    throw error;
  }
}

export function stopSubscriptionEmailJob(task: { stop: () => void } | null | undefined) {
  task?.stop();
  if (task) console.log('[SubscriptionEmails] Job stopped');
}

/**
 * Send subscription payment success email after successful payment verification.
 */
export async function sendPaymentSuccessEmail(
  email: string,
  schoolName: string,
  adminName: string,
  plan: string,
  amount: string,
  expiryDate: string,
) {
  try {
    await sendSubscriptionPaymentSuccessEmail(email, schoolName, adminName, plan, amount, expiryDate);
    console.log(`[SubscriptionEmails] ✓ Payment success email sent to ${email}`);
    return true;
  } catch (error) {
    console.error('[SubscriptionEmails] ✗ Error sending payment success email:', error);
    throw error;
  }
}
