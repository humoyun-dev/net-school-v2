// Go `access.Authorize` va `idempotency` kanonik JSON sinovlari uchun vektorlar: TS qoidalarining o‘zidan hosil qilinadi.
// Yangilash: node scripts/migration/authorize-vectors.ts
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonical } from '../../apps/api/src/common/canonical-json.ts';
import { type Action, authorize, type Target } from '../../packages/domain/src/access/authorize.ts';
import { type Actor, ROLES, type RoleAssignment } from '../../packages/domain/src/access/roles.ts';

const AUTHORIZE = fileURLToPath(new URL('../../packages/domain/src/access/authorize.ts', import.meta.url));
const ROLES_TS = fileURLToPath(new URL('../../packages/domain/src/access/roles.ts', import.meta.url));
export const VECTORS_PATH = fileURLToPath(new URL('../../tests/migration/authorize-vectors.json', import.meta.url));

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const SITE = 'site-1';
const OTHER_SITE = 'site-2';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Action faqat tur, shuning uchun ro‘yxat manba matnidan olinadi va undagi barcha 'x.y' literallari bilan solishtiriladi.
function actionsOf(source: string): Action[] {
  const union = /export type Action =([^;]*);/.exec(source)?.[1];
  if (!union) throw new Error('authorize.ts: Action turi topilmadi');
  const actions = [...union.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] as Action);
  const literals = new Set(source.match(/'[a-z_]+\.[a-z_]+'/g)?.map((x) => x.slice(1, -1)));
  if (actions.length === 0 || new Set(actions).size !== literals.size || !actions.every((a) => literals.has(a))) {
    throw new Error('authorize.ts: Action turi va ishlatilgan literallar mos emas');
  }
  return actions;
}

const a = (role: RoleAssignment['role'], organizationId: string, siteId: string | null): RoleAssignment => ({
  role,
  organizationId,
  siteId,
});
const actor = (assignments: RoleAssignment[], roomIds: string[] = []): Actor => ({
  userId: 'u',
  organizationId: ORG,
  assignments,
  roomIds,
});

// Beshta rol: org admin, site admin, it_support, teacher, student; qolganlari chekka holatlar.
const ACTORS: Record<string, Actor> = {
  orgAdmin: actor([a('school_admin', ORG, null)]),
  siteAdmin: actor([a('school_admin', ORG, SITE)]),
  itSupport: actor([a('it_support', ORG, SITE)]),
  teacher: actor([a('teacher', ORG, SITE)], ['room-assigned']),
  student: actor([a('student', ORG, SITE)]),
  nobody: actor([]),
  multi: actor([a('teacher', ORG, SITE), a('it_support', ORG, OTHER_SITE)], ['room-assigned']),
  foreignOrgAdminOnly: actor([a('school_admin', OTHER_ORG, null)]),
  mixedForeign: actor([a('school_admin', OTHER_ORG, null), a('teacher', ORG, SITE)], ['room-assigned']),
};

const own: Target = { organizationId: ORG, siteId: SITE };
const room = { roomId: 'room-assigned' };
const TARGETS: Record<string, Target> = {
  own,
  ownRoom: { ...own, ...room },
  ownRoomOther: { ...own, roomId: 'room-other' },
  ownRoomOwnerSelf: { ...own, ...room, ownerUserId: 'u' },
  ownRoomOwnerOther: { ...own, ...room, ownerUserId: 'someone-else' },
  ownRoomOtherOwnerSelf: { ...own, roomId: 'room-other', ownerUserId: 'u' },
  ownNoRoomOwnerSelf: { ...own, ownerUserId: 'u' },
  foreignSite: { organizationId: ORG, siteId: OTHER_SITE },
  foreignSiteRoomOwnerSelf: { organizationId: ORG, siteId: OTHER_SITE, ...room, ownerUserId: 'u' },
  nullSite: { organizationId: ORG, siteId: null },
  noSite: { organizationId: ORG },
  foreignOrg: { organizationId: OTHER_ORG, siteId: SITE },
  foreignOrgNullSite: { organizationId: OTHER_ORG, siteId: null },
  roleTeacherSameSite: { ...own, role: a('teacher', ORG, SITE) },
  roleAdminSameSite: { ...own, role: a('school_admin', ORG, SITE) },
  roleTeacherOtherSite: { ...own, role: a('teacher', ORG, OTHER_SITE) },
  roleAdminOrgWide: { ...own, role: a('school_admin', ORG, null) },
  roleForeignOrg: { ...own, role: a('teacher', OTHER_ORG, SITE) },
  roleOnNullSite: { organizationId: ORG, siteId: null, role: a('school_admin', ORG, null) },
};

// JS: JSON.parse natijasi `canonical()` ga beriladi. Kirish JSON matni sifatida saqlanadi, shunda Go ham xuddi shuni o‘qiydi.
const CANONICAL_INPUTS = [
  '{"b":1,"a":[{"d":1,"c":2}]}',
  '{}',
  '[]',
  'null',
  '{"x":null,"y":[null,true,false],"z":{}}',
  '[1,1.5,-0,0.1,0.30000000000000004,1e21,1e-7,123456789012345680000,1e300,-1.25e-10,100,1E2,4.0]',
  '{"text":"a\\"b\\\\c\\n\\t\\u0001\\u001f d\\u007f<>&\\u2028\\u2029é€😀"}',
  '{"é":1,"z":2,"😀":3,"\\uffff":4,"A":5,"a":6,"":7}',
  '{"nested":{"b":[{"y":1,"x":[{"k":"v"}]}],"a":1}}',
  '{"actorUserId":"7c0c3a2e-0000-4000-8000-000000000001","ids":["a","b"],"count":3,"flag":false}',
];

export function generate(): string {
  const authorizeSource = readFileSync(AUTHORIZE, 'utf8');
  const actions = actionsOf(authorizeSource);
  const used = new Set(Object.values(ACTORS).flatMap((x) => x.assignments.map((y) => y.role)));
  const missingRole = ROLES.find((role) => !used.has(role));
  if (missingRole) throw new Error(`roles.ts: ${missingRole} roli uchun aktor yo‘q`);
  const targets = Object.entries(TARGETS);
  const decisions = Object.fromEntries(
    actions.map((action) => [
      action,
      Object.fromEntries(
        Object.entries(ACTORS).map(([name, who]) => [
          name,
          targets.map(([, target]) => (authorize(who, action, target).allowed ? '1' : '0')).join(''),
        ]),
      ),
    ]),
  );
  return `${JSON.stringify(
    {
      sources: { 'authorize.ts': sha256(authorizeSource), 'roles.ts': sha256(readFileSync(ROLES_TS, 'utf8')) },
      actions,
      roles: ROLES,
      actors: ACTORS,
      targets: targets.map(([name, target]) => ({ name, target })),
      decisions,
      canonical: CANONICAL_INPUTS.map((input) => {
        const text = canonical(JSON.parse(input));
        return { input, canonical: text, sha256: sha256(text) };
      }),
    },
    null,
    2,
  )}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(VECTORS_PATH, generate());
