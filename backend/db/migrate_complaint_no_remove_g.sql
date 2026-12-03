-- Remove the legacy "G" segment from complaint numbers, e.g. PR/G/001/2026 -> PR/001/2026.
-- Safe to run multiple times.
BEGIN TRAN;

UPDATE dbo.tbl_NewComplaint
SET CompNo = REPLACE(CompNo, N'/G/', N'/')
WHERE CompNo LIKE N'%/G/%';

UPDATE dbo.tbl_AuditTrail
SET CompNo = REPLACE(CompNo, N'/G/', N'/')
WHERE CompNo LIKE N'%/G/%';

COMMIT;
