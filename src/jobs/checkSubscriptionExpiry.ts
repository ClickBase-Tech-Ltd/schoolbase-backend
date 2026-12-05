import { PrismaClient, SchoolPlan } from '@prisma/client';
import cron from 'node-cron';
import {
  SUBSCRIPTION_GRACE_PERIOD_DAYS,
} from '../services/subscription-billing.js';

const prisma = new PrismaClient();
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const PAID_PLANS: SchoolPlan[] = [SchoolPlan.STARTER, SchoolPlan.GROWTH, SchoolPlan.ENTERPRISE];

interface SubscriptionCheckResult {
  checked: number;
  suspended: number;
  errors: string[];
}

/**
 * Suspends paid subscriptions only after the 3-day renewal grace period.
 * The conditional update protects renewals completed while the job is running.
 */
export async function checkAndSuspendExpiredSubscriptions(): Promise<SubscriptionCheckResult> {
  const result: SubscriptionCheckResult = { checked: 0, suspended: 0, errors: [] };
  const now = new Date();
  const suspensionCutoff = new Date(now.getTime() - SUBSCRIPTION_GRACE_PERIOD_DAYS * DAY_IN_MILLISECONDS);

  try {
    console.log(`[SubscriptionExpiry] Starting expiry check at ${now.toISOString()}`);
    const expiredSchools = await prisma.school.findMany({
      where: {
        status: 'ACTIVE',
        plan: { in: PAID_PLANS },
        subscriptionExpiresAt: { not: null, lte: suspensionCutoff },
      },
      select: {
        id: true,
        name: true,
        slug: true,
        subscriptionExpiresAt: true,
      },
    });

    result.checked = expiredSchools.length;
    console.log(`[SubscriptionExpiry] Found ${expiredSchools.length} subscriptions past grace`);

    for (const school of expiredSchools) {
      try {
        const update = await prisma.school.updateMany({
          where: {
            id: school.id,
            status: 'ACTIVE',
            subscriptionExpiresAt: school.subscriptionExpiresAt,
          },
          data: { status: 'SUSPENDED' },
        });

        if (update.count === 0) {
          console.log(`[SubscriptionExpiry] Skipped ${school.name}; its subscription changed during processing`);
          continue;
        }

        result.suspended++;
        console.log(
          `[SubscriptionExpiry] Suspended school: ${school.name} (${school.slug}) after grace ended at ${school.subscriptionExpiresAt}`,
        );
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        result.errors.push(`Failed to suspend ${school.name}: ${errorMessage}`);
        console.error(`[SubscriptionExpiry] Error suspending ${school.name}:`, error);
      }
    }

    console.log(
      `[SubscriptionExpiry] Job completed: ${result.suspended} suspended, ${result.errors.length} errors`,
    );
    return result;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    result.errors.push(`Job failed: ${errorMessage}`);
    console.error('[SubscriptionExpiry] Job error:', error);
    return result;
  }
}

/**
 * Initialize the subscription expiry check job.
 * Runs hourly, so access is suspended shortly after the grace deadline.
 */
export function initializeSubscriptionExpiryJob() {
  try {
    const task = cron.schedule('0 * * * *', async () => {
      console.log('[SubscriptionExpiry] Cron job triggered');
      await checkAndSuspendExpiredSubscriptions();
    });

    console.log('✓ Subscription expiry job initialized (runs hourly)');
    return task;
  } catch (error) {
    console.error('✗ Failed to initialize subscription expiry job:', error);
    throw error;
  }
}

export function stopSubscriptionExpiryJob(task: { stop: () => void } | null | undefined) {
  task?.stop();
  if (task) console.log('[SubscriptionExpiry] Job stopped');
}
