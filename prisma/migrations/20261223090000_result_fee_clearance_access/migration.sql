ALTER TABLE `School`
  ADD COLUMN `resultFeeRestrictionEnabled` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `resultFeeClearanceScope` VARCHAR(191) NOT NULL DEFAULT 'CURRENT_TERM',
  ADD COLUMN `resultFeeAdminOverrideEnabled` BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE `ResultAccessOverride` (
  `id` VARCHAR(191) NOT NULL,
  `schoolId` VARCHAR(191) NOT NULL,
  `studentId` VARCHAR(191) NOT NULL,
  `academicYearId` VARCHAR(191) NOT NULL,
  `termId` VARCHAR(191) NOT NULL,
  `administratorId` VARCHAR(191) NOT NULL,
  `reason` VARCHAR(1000) NOT NULL,
  `grantedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `revokedAt` DATETIME(3) NULL,
  `revokedBy` VARCHAR(191) NULL,
  `revokeReason` VARCHAR(1000) NULL,

  INDEX `ResultAccessOverride_schoolId_studentId_termId_revokedAt_idx` (`schoolId`, `studentId`, `termId`, `revokedAt`),
  INDEX `ResultAccessOverride_academicYearId_idx` (`academicYearId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `ResultAccessOverride_schoolId_fkey` FOREIGN KEY (`schoolId`) REFERENCES `School` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `ResultAccessOverride_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `Pupil` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `ResultAccessOverride_academicYearId_fkey` FOREIGN KEY (`academicYearId`) REFERENCES `AcademicYear` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `ResultAccessOverride_termId_fkey` FOREIGN KEY (`termId`) REFERENCES `Term` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;