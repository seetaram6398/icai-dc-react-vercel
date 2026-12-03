IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyReceivedDate') IS NULL
  ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyReceivedDate DATETIME NULL;
IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyReminderCount') IS NULL
  ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyReminderCount INT NOT NULL CONSTRAINT DF_tbl_NewComplaint_HardCopyReminderCount DEFAULT (0);
IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyLastReminderDate') IS NULL
  ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyLastReminderDate DATETIME NULL;

IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 138)
  INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda)
  VALUES (138, N'Wait for Hard Copy', 138, NULL, NULL, NULL, N'4', N'5', N'Wait for Hard Copy');
