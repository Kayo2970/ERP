import assert from 'node:assert/strict';
import { buildCertificateSampleCsv, parseCertificateRecipientsCsv } from '../src/lib/csv.ts';
import { MemberWriteSchema } from '../src/lib/validation.ts';

// 1. Sample CSV round-trips cleanly through the parser
const sample = buildCertificateSampleCsv();
const parsedSample = parseCertificateRecipientsCsv(sample, new Set(['dr.meera.nair@example.com']));
assert.equal(parsedSample.headerError, undefined);
assert.equal(parsedSample.rows.length, 3);
assert.equal(parsedSample.rows[0].name, 'Aarav Sharma');
assert.equal(parsedSample.rows[0].email, 'aarav.sharma@example.com');
assert.equal(parsedSample.rows[0].organisation, 'MSRUAS FET');
assert.equal(parsedSample.rows[0].category, 'Student');
assert.equal(parsedSample.rows[0].error, undefined);
assert.equal(parsedSample.rows[0].duplicate, false);

// Row with empty email is allowed (download-only certificate)
assert.equal(parsedSample.rows[2].name, 'Rohan Verma');
assert.equal(parsedSample.rows[2].email, '');
assert.equal(parsedSample.rows[2].error, undefined);

// 2. Quote-aware parsing, BOM stripping, duplicate detection, and row validation
const customCsv = '\uFEFFName,Email,Organization,Category\n'
  + '"Priya, Jr.",priya@test.org,"Acme, Inc.",Delegate\n'
  + 'Bad Email,not-an-email,Org,Guest\n'
  + ',missing@name.org,Org,Guest\n'
  + 'Duplicate Existing,existing@test.org,Org,Student\n'
  + 'Duplicate In File,priya@test.org,Org,Student\n';

const parsedCustom = parseCertificateRecipientsCsv(customCsv, new Set(['existing@test.org']));
assert.equal(parsedCustom.headerError, undefined);
assert.equal(parsedCustom.rows.length, 5);
assert.equal(parsedCustom.rows[0].name, 'Priya, Jr.');
assert.equal(parsedCustom.rows[0].organisation, 'Acme, Inc.');
assert.equal(parsedCustom.rows[0].error, undefined);
assert.equal(parsedCustom.rows[1].error, 'Invalid email address');
assert.equal(parsedCustom.rows[2].error, 'Missing name');
assert.equal(parsedCustom.rows[3].duplicate, true);
assert.equal(parsedCustom.rows[4].duplicate, true);

// 3. Missing Name header returns headerError
const badHeader = parseCertificateRecipientsCsv('Email,Category\na@b.com,Student\n');
assert.ok(badHeader.headerError);

// 4. MemberWriteSchema accepts approverOverrideId (string, empty string to clear, null)
assert.equal(MemberWriteSchema.safeParse({ approverOverrideId: 'm2' }).success, true);
assert.equal(MemberWriteSchema.safeParse({ approverOverrideId: '' }).success, true);
assert.equal(MemberWriteSchema.safeParse({ approverOverrideId: null }).success, true);
assert.equal(MemberWriteSchema.safeParse({ approverOverrideId: 123 }).success, false);

console.log('verify-approver-override-and-cert-csv: all assertions passed.');
