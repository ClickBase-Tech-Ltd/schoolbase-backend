CREATE TABLE `SubscriptionReminderDelivery` (
  `id` VARCHAR(191) NOT NULL,
  `schoolId` VARCHAR(191) NOT NULL,
  `subscriptionExpiresAt` DATETIME(3) NOT NULL,
  `stage` VARCHAR(32) NOT NULL,
  `recipientEmail` VARCHAR(191) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'PROCESSING',
  `claimedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `sentAt` DATETIME(3) NULL,
  `lastError` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `SubscriptionReminderDelivery_cycle_recipient_key` (`schoolId`, `subscriptionExpiresAt`, `stage`, `recipientEmail`),
  INDEX `SubscriptionReminderDelivery_schoolId_subscriptionExpiresAt_idx` (`schoolId`, `subscriptionExpiresAt`),
  INDEX `SubscriptionReminderDelivery_status_claimedAt_idx` (`status`, `claimedAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `SubscriptionReminderDelivery_schoolId_fkey`
    FOREIGN KEY (`schoolId`) REFERENCES `School` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
