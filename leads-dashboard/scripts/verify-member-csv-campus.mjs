import assert from 'node:assert';

function normalizeMemberCampus(raw) {
  const v = (raw || '').trim().toLowerCase();
  if (!v) return undefined;
  if (v.includes('both')) return 'Both Campuses';
  if (v.includes('rtc')) return 'RTC Campus';
  if (v.includes('gg')) return 'GG Campus';
  return undefined;
}

function resolveFacultyCsvMember(role, department, campusRaw) {
  const roleLower = (role || '').toLowerCase();
  const campus = normalizeMemberCampus(campusRaw) || normalizeMemberCampus(role);
  if (roleLower.includes('events head') || roleLower.includes('head of events') || roleLower.includes('head of event')) {
    const eventCampus = campus === 'RTC Campus' ? 'RTC Campus' : 'GG Campus';
    return {
      role: `Head of Events (${eventCampus})`,
      department: department || 'Events',
      tier: eventCampus === 'GG Campus' ? 2.5 : 3,
      campus: eventCampus,
    };
  }
  if (roleLower.includes('centre head') || roleLower.includes('center head')) {
    return { role: role || 'Centre Head', department: department || 'Faculty Oversight', tier: 2, campus };
  }
  if (roleLower.includes('finance')) {
    return { role: role || 'Head of Finance', department: department || 'Finance & Sponsorships', tier: 3, campus };
  }
  return { role: role || 'Faculty Member', department: department || 'Faculty', tier: 4, campus };
}

console.log('Testing CSV campus normalization and privilege derivation...');

assert.strictEqual(normalizeMemberCampus('GG Campus'), 'GG Campus');
assert.strictEqual(normalizeMemberCampus('rtc'), 'RTC Campus');
assert.strictEqual(normalizeMemberCampus('Both Campuses'), 'Both Campuses');
assert.strictEqual(normalizeMemberCampus(''), undefined);

const ggHead = resolveFacultyCsvMember('Events Head', '', 'GG Campus');
assert.strictEqual(ggHead.role, 'Head of Events (GG Campus)');
assert.strictEqual(ggHead.tier, 2.5);
assert.strictEqual(ggHead.campus, 'GG Campus');

const rtcHead = resolveFacultyCsvMember('Events Head', '', 'RTC Campus');
assert.strictEqual(rtcHead.role, 'Head of Events (RTC Campus)');
assert.strictEqual(rtcHead.tier, 3);
assert.strictEqual(rtcHead.campus, 'RTC Campus');

const inferredRtcHead = resolveFacultyCsvMember('Head of Events (RTC Campus)', '', '');
assert.strictEqual(inferredRtcHead.role, 'Head of Events (RTC Campus)');
assert.strictEqual(inferredRtcHead.tier, 3);
assert.strictEqual(inferredRtcHead.campus, 'RTC Campus');

const prof = resolveFacultyCsvMember('Assistant Professor', 'Faculty Advisory', 'GG Campus');
assert.strictEqual(prof.role, 'Assistant Professor');
assert.strictEqual(prof.tier, 4);
assert.strictEqual(prof.campus, 'GG Campus');

console.log('All CSV campus checks passed.');
