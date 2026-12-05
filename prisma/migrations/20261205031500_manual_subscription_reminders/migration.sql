ALTER TABLE `School`
  ADD COLUMN `manualSubscriptionReminderCooldownUntil` DATETIME(3) NULL,
  ADD COLUMN `lastManualSubscriptionReminderAt` DATETIME(3) NULL,
  ADD COLUMN `lastManualSubscriptionReminderOutcome` VARCHAR(24) NULL;
