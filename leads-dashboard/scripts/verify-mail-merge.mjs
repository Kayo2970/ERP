import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  applyMailMerge,
  findUnknownPlaceholders,
  gridToCsv,
  htmlToPlainText,
  isValidEmail,
  parseMailMergeGrid,
  plainTextToHtml,
  sanitizeEditorHtml,
} from '../src/lib/mail-merge.ts';

console.log('Testing mail-merge.ts...');

// 1. applyMailMerge: {{column_name}} + backward-compatible @name / @email
const row = { name: 'Asha Rao', email: 'asha@msruas.ac.in', company: 'LEADS', campus: 'GG Campus' };
assert.strictEqual(
  applyMailMerge('Hi {{name}}, welcome to {{ Company }} ({{campus}})!', row),
  'Hi Asha Rao, welcome to LEADS (GG Campus)!'
);
assert.strictEqual(
  applyMailMerge('Hi @name, your email is @email (contact ops@name.com or team@email.org).', row),
  'Hi Asha Rao, your email is asha@msruas.ac.in (contact ops@name.com or team@email.org).'
);
assert.strictEqual(
  applyMailMerge('Unknown {{missing_col}} stays intact.', row),
  'Unknown {{missing_col}} stays intact.'
);

// 2. findUnknownPlaceholders
assert.deepStrictEqual(
  findUnknownPlaceholders('Hello {{name}}, {{Company}}, {{role}}, {{badge_id}}', ['name', 'company']),
  ['role', 'badge_id']
);

// 3. parseMailMergeGrid + gridToCsv
const csvInput = [
  'Full Name,Email Address,Company,Role',
  'Asha Rao,asha@msruas.ac.in,"LEADS, Inc.",Lead',
  'Bad Row,not-an-email,Acme,Guest',
  'Dup Row,asha@msruas.ac.in,Acme,Guest',
].join('\n');

const parsedCsv = parseMailMergeGrid(csvInput);
assert.deepStrictEqual(parsedCsv.columns, ['name', 'email', 'company', 'role']);
assert.strictEqual(parsedCsv.rows.length, 3);
assert.strictEqual(parsedCsv.rows[0].company, 'LEADS, Inc.');
assert.strictEqual(parsedCsv.skipped.length, 2);
assert.strictEqual(parsedCsv.skipped[0].line, 3);
assert.strictEqual(parsedCsv.skipped[1].line, 4);

// TSV 2D paste without header + angle address
const tsvNoHeader = 'kabir@example.com\tKabir\tRTC Campus\n"Jane Doe <jane@example.com>"';
const parsedTsv = parseMailMergeGrid(tsvNoHeader);
assert.ok(parsedTsv.columns.includes('email'));
assert.ok(parsedTsv.columns.includes('name'));
assert.strictEqual(parsedTsv.rows[0].email, 'kabir@example.com');
assert.strictEqual(parsedTsv.rows[0].name, 'Kabir');

// gridToCsv round-trip with Record<string, string>[]
const csvOut = gridToCsv(parsedCsv.columns, parsedCsv.rows.slice(0, 1));
assert.strictEqual(
  csvOut,
  'name,email,company,role\nAsha Rao,asha@msruas.ac.in,"LEADS, Inc.",Lead'
);

// isValidEmail
assert.strictEqual(isValidEmail('valid.user@msruas.ac.in'), true);
assert.strictEqual(isValidEmail('invalid@'), false);

// 4. HTML <-> plain text + sanitization
const dirty = '<p onclick="alert(1)">Hello <b>World</b></p><script>evil()</script><a href="javascript:void(0)">x</a>';
const clean = sanitizeEditorHtml(dirty);
assert.ok(!clean.includes('<script'));
assert.ok(!clean.includes('onclick'));
assert.ok(!clean.includes('javascript:'));
assert.ok(clean.includes('<b>World</b>'));

const html = plainTextToHtml('Line 1\nLine 2\n\nPara 2 <tag>');
assert.strictEqual(html, '<p>Line 1<br>Line 2</p><p>Para 2 &lt;tag&gt;</p>');
assert.strictEqual(htmlToPlainText('<p>Line 1<br>Line 2</p><p>Para 2 &amp; more</p>'), 'Line 1\nLine 2\nPara 2 & more');

// 5. Verify email-service.ts and API routes expose the new options
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const emailServiceSrc = readFileSync(path.join(__dirname, '../src/lib/email-service.ts'), 'utf8');
const sendRouteSrc = readFileSync(path.join(__dirname, '../src/app/api/email/send/route.ts'), 'utf8');
const previewRouteSrc = readFileSync(path.join(__dirname, '../src/app/api/email/preview/route.ts'), 'utf8');

for (const token of ['bodyIsHtml?: boolean', 'sendAt?: string', 'unsubscribeFooter?: boolean']) {
  assert.ok(emailServiceSrc.includes(token), `email-service.ts missing ${token}`);
}
assert.ok(sendRouteSrc.includes('bodyIsHtml'), 'send/route.ts missing bodyIsHtml');
assert.ok(sendRouteSrc.includes('sendAt'), 'send/route.ts missing sendAt');
assert.ok(sendRouteSrc.includes('unsubscribeFooter'), 'send/route.ts missing unsubscribeFooter');
assert.ok(previewRouteSrc.includes('bodyIsHtml'), 'preview/route.ts missing bodyIsHtml');

console.log('All mail-merge checks passed.');
