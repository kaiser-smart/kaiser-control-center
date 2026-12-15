import { transactionTime } from './ccs-import.js';

const fail = () => { throw Object.assign(new Error('ccs_source_contract_invalid'), { code: 'ccs_source_contract_invalid' }); };
const date = value => /^20\d\d-\d\d-\d\d$/.test(value || '') && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const text = (value, min, max) => typeof value === 'string' && value.trim().length >= min && value.length <= max;

// An administrator must first verify the source contract. Merely knowing the
// country, product label or browser timezone never enables these conversions.
export function readCcsSourceContract(env, account) {
  if (!env.CCS_SOURCE_CONTRACT_JSON) return null;
  if (typeof env.CCS_SOURCE_CONTRACT_JSON !== 'string' || env.CCS_SOURCE_CONTRACT_JSON.length > 16000) fail();
  let contract;
  try { contract = JSON.parse(env.CCS_SOURCE_CONTRACT_JSON); } catch { fail(); }
  if (!contract || contract.version !== 1 || contract.status !== 'confirmed' || contract.accountId !== account || !['Europe/Prague', 'UTC'].includes(contract.timezone) ||
      !date(contract.validFrom) || (contract.validTo !== null && contract.validTo !== undefined && !date(contract.validTo)) || (contract.validTo && contract.validTo < contract.validFrom) ||
      !text(contract.evidenceId, 8, 2000) || !text(contract.confirmedBy, 1, 200) ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(contract.confirmedAt || '') || !date(contract.confirmedAt.slice(0, 10)) || !Number.isFinite(Date.parse(contract.confirmedAt)) || Date.parse(contract.confirmedAt) > Date.now() ||
      !contract.units || typeof contract.units !== 'object' || Array.isArray(contract.units)) fail();
  const entries = Object.entries(contract.units);
  if (!entries.length || entries.length > 100 || entries.some(([product, unit]) => !text(product, 1, 160) || !['l', 'kWh', 'kg', 'ks'].includes(unit))) fail();
  return { version: 1, status: 'confirmed', accountId: account, timezone: contract.timezone, validFrom: contract.validFrom, validTo: contract.validTo || null, evidenceId: contract.evidenceId.trim(), confirmedBy: contract.confirmedBy.trim(), confirmedAt: new Date(contract.confirmedAt).toISOString(), units: new Map(entries) };
}

export function applyCcsSourceContract(row, contract) {
  const applicable = Boolean(contract && row.accountId === contract.accountId && row.time.date >= contract.validFrom && (!contract.validTo || row.time.date <= contract.validTo));
  const warnings = row.warnings.filter(value => !row.time.warnings.includes(value));
  if (!applicable) {
    row.time = { ...row.time, utc: null, from: null, to: null, timezoneVerified: false, timezone: null };
    row.unit = null; row.unitVerified = false;
    row.warnings = [...new Set([...warnings, ...row.time.warnings, 'timezone_not_verified'])];
  } else {
    row.time = { ...transactionTime(row.raw['Datum transakce'], row.raw['Čas transakce'], { timezone: contract.timezone }), timezoneVerified: true, timezone: contract.timezone };
    row.unit = contract.units.get(row.product) || null;
    row.unitVerified = row.unit !== null;
    row.warnings = [...new Set([...warnings.filter(value => value !== 'timezone_not_verified' && !(row.unitVerified && value === 'unit_not_present_in_export')), ...row.time.warnings])];
    row.sourceContract = { version: contract.version, evidenceId: contract.evidenceId, confirmedBy: contract.confirmedBy, confirmedAt: contract.confirmedAt, validFrom: contract.validFrom, validTo: contract.validTo };
  }
  // Keep the duplicate candidate stable when a contract is confirmed later.
  // Local source time remains original evidence even when its UTC is known.
  row.preciseKey = row.time.local ? JSON.stringify([row.candidateKey, row.time.local]) : null;
  return row;
}

export function ccsContractEvidence(rows, contract, job) {
  const coversPeriod = Boolean(contract && job.from_date >= contract.validFrom && (!contract.validTo || job.to_date <= contract.validTo));
  return {
    timezoneVerified: coversPeriod && rows.every(row => row.time.timezoneVerified === true),
    unitsVerified: coversPeriod && rows.every(row => row.unitVerified === true),
    ...(coversPeriod ? { version: contract.version, evidenceId: contract.evidenceId, confirmedAt: contract.confirmedAt, confirmedBy: contract.confirmedBy, timezone: contract.timezone } : {})
  };
}
