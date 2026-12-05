-- SMART_ODPADY_CORE only. Requested production recovery on 2026-12-05.
-- Verified production measurements: CORE 304611328, ARCHIVE 6958612480,
-- AUDIT 3135778816 bytes. AUDIT exceeded its old 3 GB import allowance;
-- the database's 10 GB physical ceiling was not exhausted.
-- Increase only AUDIT's bounded allowance to 4 GB. Keep ARCHIVE at 7 GB,
-- CORE at 500 MB, every per-page measurement, and all financial gates.
-- Preserve the mapping revision: it participates in source fingerprints. The
-- capacity approval/evidence fields carry this operational change independently.
-- A zero-row result means the reviewed contract changed: re-read, do not force.
UPDATE vistos_integration_contracts
SET contract_json=json_set(contract_json,
 '$.capacityEvidence.autoRecovery.maxSizeBytes.audit',4000000000,
 '$.capacityEvidence.autoRecovery.approvedAt','2026-12-05T18:04:57Z',
 '$.capacityEvidence.autoRecovery.evidenceId','jobs-recovery-20261205-audit')
WHERE installation='kaiserservis.myvistos.com'
 AND revision='jobs-recovery-2026-10-27-v1'
 AND json_extract(contract_json,'$.capacityEvidence.autoRecovery.maxSizeBytes.core')=500000000
 AND json_extract(contract_json,'$.capacityEvidence.autoRecovery.maxSizeBytes.archive')=7000000000
 AND json_extract(contract_json,'$.capacityEvidence.autoRecovery.maxSizeBytes.audit')=3000000000;
