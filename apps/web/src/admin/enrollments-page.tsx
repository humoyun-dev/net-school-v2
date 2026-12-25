import {
  type ChromeosToken,
  type CreateChromeosTokenResponse,
  type CreateEnrollmentResponse,
  chromeosTokenSchema,
  createChromeosTokenResponseSchema,
  createEnrollmentBatchResponseSchema,
  type Device,
  deviceSchema,
  type Enrollment,
  enrollmentSchema,
  roomSchema,
} from '@netschool/contracts';
import { ChevronLeft, ChevronRight, Download, Laptop, LayoutGrid, Monitor } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { DropdownMenuItem } from '../ui/dropdown-menu.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { useWhen, When } from '../ui/when.tsx';
import { FormDialog, useAdminSites, useLoad } from './common.tsx';
import { enrollmentsCsv } from './csv.ts';
import { Copyable, CopyButton, SecretOnce } from './secret-once.tsx';

const enrollmentsSchema = z.object({ enrollments: z.array(enrollmentSchema) });
const chromeosTokensSchema = z.object({ tokens: z.array(chromeosTokenSchema) });
const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const devicesSchema = z.object({ devices: z.array(deviceSchema) });
type Room = z.infer<typeof roomSchema>;

// single — bir martalik kod (har kompyuterga o'ziniki); windows va chromeos — ko'p martalik xona kodi.
const KINDS = [
  ['windows', LayoutGrid],
  ['single', Monitor],
  ['chromeos', Laptop],
] as const;
type Kind = (typeof KINDS)[number][0];

// Foydalanuvchi uchun hamma kod bitta ro'yxat: yangisi oldinda. ended — nega ishlamaydi (null — hali ishlaydi).
const toCodes = (enrollments: Enrollment[], tokens: ChromeosToken[], devices: Device[]) =>
  [
    ...enrollments.map((e) => ({
      ...e,
      kind: 'single' as Kind,
      ended: e.status === 'pending' ? null : e.status,
      hostname: devices.find((d) => d.id === e.deviceId)?.hostname,
    })),
    ...tokens.map((k) => ({
      ...k,
      kind: k.platform as Kind,
      ended: k.status === 'active' ? null : k.status,
      hostname: undefined,
    })),
  ].toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
type Code = ReturnType<typeof toCodes>[number];

const ENDED_TONE = { claimed: 'success', expired: 'neutral', revoked: 'danger' } as const;

export function EnrollmentsPage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <EnrollmentsPanel />
    </RequireRole>
  );
}

function EnrollmentsPanel() {
  const api = useApi();
  const t = useT();
  const when = useWhen();
  const errorText = useErrorText();
  const [params, setParams] = useSearchParams();
  const { sites, error: sitesError } = useAdminSites(['school_admin', 'it_support']);
  const site = sites?.find((s) => s.id === params.get('site')) ?? sites?.[0];
  const [issuing, setIssuing] = useState<Kind | null>(null);
  const [stopping, setStopping] = useState<Code | null>(null);
  // Kodlar faqat shu holatda: dialog yopilgach yo'qoladi.
  const [issued, setIssued] = useState<CreateEnrollmentResponse[] | null>(null);
  const [issuedRoom, setIssuedRoom] = useState<CreateChromeosTokenResponse | null>(null);
  const data = useLoad(site ? `enrollments:${site.id}` : null, async (signal) => {
    const [{ enrollments }, { rooms }, { devices }, { tokens }] = await Promise.all([
      api.get(`/api/v1/sites/${site?.id}/enrollments`, enrollmentsSchema, signal),
      api.get(`/api/v1/sites/${site?.id}/rooms`, roomsSchema, signal),
      api.get(`/api/v1/sites/${site?.id}/devices`, devicesSchema, signal),
      api.get(`/api/v1/sites/${site?.id}/enrollments/chromeos`, chromeosTokensSchema, signal),
    ]);
    return { rooms, codes: toCodes(enrollments, tokens, devices) };
  });
  const rooms = data.data?.rooms ?? [];
  const live = data.data?.codes.filter((c) => c.ended === null) ?? [];
  const old = data.data?.codes.filter((c) => c.ended !== null) ?? [];
  const roomName = (id: string | null) => rooms.find((r) => r.id === id)?.name ?? t('devices.noRoom');
  const problem = sitesError || data.error ? errorText(sitesError ?? data.error) : null;

  return (
    <>
      <Toolbar
        title={t('devices.tokens')}
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('devices.back')} className="-ml-2">
            <Link to={`/admin/devices${site ? `?site=${site.id}` : ''}`}>
              <ChevronLeft />
            </Link>
          </Button>
        }
        below={
          (sites?.length ?? 0) > 1 && (
            <Select
              aria-label={t('users.site')}
              value={site?.id ?? ''}
              onChange={(e) => setParams({ site: e.target.value })}
            >
              {sites?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          )
        }
      />
      <div className="page">
        {problem && <Notice tone="error">{problem}</Notice>}
        {sites && !site && (
          <Notice
            action={
              <Button asChild variant="secondary">
                <Link to="/admin/sites">{t('nav.sites')}</Link>
              </Button>
            }
          >
            {t('sites.empty')}
          </Notice>
        )}
        {site && (
          <section>
            <h2 className="mb-3 text-lg font-semibold">{t('tokens.question')}</h2>
            <ul className="grid gap-4 xl:grid-cols-3">
              {KINDS.map(([kind, Icon]) => (
                <li
                  key={kind}
                  className="relative flex items-start gap-4 rounded-[var(--radius-group)] border border-separator bg-card p-5 transition-colors hover:border-primary has-[button:focus-visible]:outline-2 has-[button:focus-visible]:outline-offset-2 has-[button:focus-visible]:outline-primary"
                >
                  <span className="grid size-11 shrink-0 place-items-center rounded-[var(--radius-control)] bg-selection text-primary">
                    <Icon aria-hidden className="size-6" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="font-semibold">
                      {/* Butun karta bosiladi, tugmaning nomi esa faqat sarlavha. */}
                      <button
                        type="button"
                        disabled={!data.data}
                        className="text-left outline-none after:absolute after:inset-0"
                        aria-describedby={`kind-${kind}`}
                        onClick={() => setIssuing(kind)}
                      >
                        {t(`tokens.kind.${kind}`)}
                      </button>
                    </h3>
                    <p id={`kind-${kind}`} className="mt-1 text-pretty text-muted-foreground">
                      {t(`tokens.kind.${kind}.hint`)}
                    </p>
                  </div>
                  <ChevronRight aria-hidden className="mt-0.5 size-5 shrink-0 opacity-50" />
                </li>
              ))}
            </ul>
          </section>
        )}
        {site && !data.data && !problem && <Notice>{t('common.loading')}</Notice>}
        {data.data && (
          <section>
            <h2 className="mb-3 text-lg font-semibold">{t('tokens.list')}</h2>
            {live.length === 0 && <p className="text-muted-foreground">{t('tokens.empty')}</p>}
            {live.length > 0 && (
              <ul className="group-box @container">
                {live.map((c) => (
                  <CodeRow key={c.id} code={c} room={roomName(c.roomId)}>
                    <span className="text-sm text-muted-foreground @max-2xl:order-last @max-2xl:w-full">
                      {t('tokens.until', { when: when(c.expiresAt) })}
                    </span>
                    <RowMenu name={`${roomName(c.roomId)}, ${t(`tokens.kind.${c.kind}`)}`}>
                      <DropdownMenuItem className="text-destructive" onSelect={() => setStopping(c)}>
                        {t('tokens.act.stop')}
                      </DropdownMenuItem>
                    </RowMenu>
                  </CodeRow>
                ))}
              </ul>
            )}
          </section>
        )}
        {old.length > 0 && (
          <details>
            <summary className="w-fit font-medium text-muted-foreground hover:text-foreground">
              {t('tokens.old', { n: old.length })}
            </summary>
            <ul className="group-box @container mt-3">
              {old.map((c) => (
                <CodeRow key={c.id} code={c} room={roomName(c.roomId)}>
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm @max-2xl:order-last @max-2xl:w-full">
                    {c.hostname && <span className="font-medium">{c.hostname}</span>}
                    {c.ended && <Badge tone={ENDED_TONE[c.ended]}>{t(`tokens.status.${c.ended}`)}</Badge>}
                    <span className="text-muted-foreground">
                      {t('tokens.created')}: <When at={c.createdAt} />
                    </span>
                  </span>
                </CodeRow>
              ))}
            </ul>
          </details>
        )}
      </div>

      {issuing === 'single' && site && (
        <IssueDialog
          siteId={site.id}
          rooms={rooms}
          onIssued={(list) => {
            setIssued(list);
            data.reload();
          }}
          onClose={() => setIssuing(null)}
        />
      )}
      {(issuing === 'windows' || issuing === 'chromeos') && site && (
        <IssueRoomDialog
          platform={issuing}
          siteId={site.id}
          rooms={rooms}
          onIssued={(token) => {
            setIssuedRoom(token);
            data.reload();
          }}
          onClose={() => setIssuing(null)}
        />
      )}
      {stopping && (
        <FormDialog
          title={t('tokens.stop')}
          description={t(`tokens.stop.${stopping.kind}`)}
          submitLabel={t('tokens.act.stop')}
          destructive
          onSubmit={async () => {
            await (stopping.kind === 'single'
              ? api.send('DELETE', `/api/v1/enrollments/${stopping.id}`, undefined, null)
              : api.send('POST', `/api/v1/enrollments/chromeos/${stopping.id}/revoke`, {}, null));
            data.reload();
          }}
          onClose={() => setStopping(null)}
        />
      )}
      {issued && (
        <IssuedCodes
          list={issued}
          room={(id) => rooms.find((r) => r.id === id)?.name ?? ''}
          onClose={() => setIssued(null)}
        />
      )}
      {issuedRoom && <IssuedRoomCode code={issuedRoom} onClose={() => setIssuedRoom(null)} />}
    </>
  );
}

function CodeRow(props: { code: Code; room: string; children: ReactNode }) {
  const t = useT();
  return (
    <li className="group-row flex-wrap gap-y-1">
      <span className="min-w-0 flex-1 truncate font-medium @2xl:w-44 @2xl:flex-none">{props.room}</span>
      <span className="min-w-0 text-sm text-muted-foreground @max-2xl:order-last @max-2xl:w-full @2xl:flex-1">
        {t(`tokens.kind.${props.code.kind}`)}
      </span>
      {props.children}
    </li>
  );
}

// Xona ataylab tanlanadi (yoki "keyin"): bilmay xonasiz kod olinsa, har kompyuterni qo'lda ko'chirish kerak bo'ladi.
const LATER = 'later';
const firstRoom = (rooms: Room[]) => (rooms.length > 0 ? '' : LATER);

function RoomField(props: { rooms: Room[]; value: string; onChange: (roomId: string) => void }) {
  const t = useT();
  return (
    <Field label={t('devices.room')}>
      <Select className="w-full" required value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="" disabled hidden>
          {t('tokens.roomPick')}
        </option>
        {props.rooms.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
        <option value={LATER}>{t('tokens.roomLater')}</option>
      </Select>
    </Field>
  );
}

function IssueDialog(props: {
  siteId: string;
  rooms: Room[];
  onIssued: (list: CreateEnrollmentResponse[]) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const [roomId, setRoomId] = useState(firstRoom(props.rooms));
  const [count, setCount] = useState('1');
  const [ttl, setTtl] = useState<'60' | '480' | '1440'>('1440');
  const n = Number(count);
  return (
    <FormDialog
      title={t('tokens.kind.single')}
      description={t('tokens.kind.single.hint')}
      submitLabel={t('tokens.get')}
      quiet
      disabled={!Number.isInteger(n) || n < 1 || n > 60}
      onSubmit={async () => {
        const { enrollments } = await api.send(
          'POST',
          '/api/v1/enrollments/batch',
          { siteId: props.siteId, ...(roomId === LATER ? {} : { roomId }), count: n, expiresInMinutes: Number(ttl) },
          createEnrollmentBatchResponseSchema,
        );
        props.onIssued(enrollments);
      }}
      onClose={props.onClose}
    >
      <RoomField rooms={props.rooms} value={roomId} onChange={setRoomId} />
      <Field label={t('tokens.count')}>
        <Input type="number" min={1} max={60} value={count} onChange={(e) => setCount(e.target.value)} />
      </Field>
      <Field label={t('tokens.ttl')}>
        <Select className="w-full" value={ttl} onChange={(e) => setTtl(e.target.value as typeof ttl)}>
          {(['60', '480', '1440'] as const).map((v) => (
            <option key={v} value={v}>
              {t(`tokens.ttl.${v}`)}
            </option>
          ))}
        </Select>
      </Field>
    </FormDialog>
  );
}

function IssueRoomDialog(props: {
  platform: ChromeosToken['platform'];
  siteId: string;
  rooms: Room[];
  onIssued: (token: CreateChromeosTokenResponse) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const [roomId, setRoomId] = useState(firstRoom(props.rooms));
  const windows = props.platform === 'windows';
  const [days, setDays] = useState(windows ? '1' : '30');
  // Windows xonasi uchun standart chegara 40 (tahrirlanadi, bo'shatsa cheklanmaydi).
  const [max, setMax] = useState(windows ? '40' : '');
  const n = Number(days);
  const m = Number(max);
  return (
    <FormDialog
      title={t(`tokens.kind.${props.platform}`)}
      description={t(`tokens.kind.${props.platform}.hint`)}
      submitLabel={t('tokens.get')}
      quiet
      disabled={!Number.isInteger(n) || n < 1 || n > 365 || (max !== '' && (!Number.isInteger(m) || m < 1 || m > 5000))}
      onSubmit={async () => {
        props.onIssued(
          await api.send(
            'POST',
            '/api/v1/enrollments/chromeos',
            {
              siteId: props.siteId,
              ...(roomId === LATER ? {} : { roomId }),
              expiresInDays: n,
              ...(max ? { maxDevices: m } : {}),
              ...(windows ? { platform: 'windows' } : {}),
            },
            createChromeosTokenResponseSchema,
          ),
        );
      }}
      onClose={props.onClose}
    >
      <RoomField rooms={props.rooms} value={roomId} onChange={setRoomId} />
      <Field label={t('chromeos.days')}>
        <Input type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} />
      </Field>
      <Field label={t('chromeos.maxDevices')}>
        <Input type="number" min={1} max={5000} value={max} onChange={(e) => setMax(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

// Talaba paketi (packaging/windows/student/README.md). Dastur taqiqi yoqilgan kompyuterda u faqat Program Files ostidan
// ishlaydi (docs/install/windows.md).
// Setup oynali dastur: `start /wait` siz cmd uni kutmaydi va xabarlar buyruq satri bilan aralashib ketadi.
const SETUP = 'start /wait "" NetSchool-Student-Setup.exe';
const FOLDER = 'C:\\Program Files\\NetSchool-paket';

// O'rnatuvchi oynasi shu nomli faylni o'z yonidan o'qiydi (SetupOptions.SettingsFile).
const SETTINGS = 'netschool-sozlama.json';

function save(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function Step(props: { n: number; text: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="grid size-7 shrink-0 place-items-center rounded-full bg-selection text-sm font-semibold text-primary"
      >
        {props.n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <p>{props.text}</p>
        {props.children}
      </div>
    </li>
  );
}

function IssuedRoomCode(props: { code: CreateChromeosTokenResponse; onClose: () => void }) {
  const t = useT();
  const when = useWhen();
  const { token, platform, expiresAt } = props.code;
  return (
    <SecretOnce title={t('tokens.ready')} onClose={props.onClose}>
      {platform === 'windows' ? (
        <>
          <ol className="flex flex-col gap-5">
            <Step n={1} text={t('tokens.step.open')} />
            <Step n={2} text={t('tokens.step.code', { when: when(expiresAt) })}>
              <Copyable text={token} />
            </Step>
            <Step n={3} text={t('tokens.step.window', { hub: window.location.origin })} />
          </ol>
          <p>{t('tokens.keepSafe')}</p>
          <details>
            <summary className="cursor-pointer text-sm font-medium">{t('tokens.byFile')}</summary>
            <div className="mt-4 flex flex-col gap-4">
              <p>{t('tokens.step.settings')}</p>
              <Button
                variant="secondary"
                className="self-start"
                onClick={() =>
                  save(SETTINGS, JSON.stringify({ hub: window.location.origin, token }), 'application/json')
                }
              >
                <Download aria-hidden />
                {SETTINGS}
              </Button>
              <p>
                {t('tokens.step.together', { file: SETTINGS })} {t('tokens.settingsSafe')}
              </p>
            </div>
          </details>
          <details>
            <summary className="cursor-pointer text-sm font-medium">{t('tokens.byCommand')}</summary>
            <div className="mt-4 flex flex-col gap-4">
              <ol className="flex flex-col gap-5">
                <Step n={1} text={t('tokens.step.folder', { folder: FOLDER })}>
                  <p className="text-sm text-muted-foreground">{t('tokens.step.ca')}</p>
                </Step>
                <Step n={2} text={t('tokens.step.admin')}>
                  <Copyable command text={`cd /d "${FOLDER}"`} />
                </Step>
                <Step n={3} text={t('tokens.step.run')}>
                  <Copyable
                    command
                    text={`${SETUP} --hub ${window.location.origin} --token ${token} --ca hub-ca.pem`}
                    label={t('tokens.copyCommand')}
                  />
                </Step>
              </ol>
              <p>{t('tokens.done')}</p>
            </div>
          </details>
        </>
      ) : (
        <>
          <ol className="flex flex-col gap-5">
            <Step n={1} text={t('tokens.step.google')} />
            <Step n={2} text={t('tokens.step.policy')}>
              <Copyable
                command
                text={JSON.stringify({
                  hubOrigin: { Value: window.location.origin },
                  enrollmentToken: { Value: token },
                })}
              />
            </Step>
            <Step n={3} text={t('tokens.step.save')} />
          </ol>
          <p>{t('tokens.renew')}</p>
        </>
      )}
      {platform !== 'windows' && (
        <>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('tokens.only')} ({t('tokens.until', { when: when(expiresAt) })}):
          </p>
          <Copyable text={token} />
        </>
      )}
    </SecretOnce>
  );
}

function IssuedCodes(props: {
  list: CreateEnrollmentResponse[];
  room: (id: string | null) => string;
  onClose: () => void;
}) {
  const t = useT();
  const many = props.list.length > 1;
  // Token bir martalik — har kompyuterga o'z buyrug'i. Ikki qator: cmd.exe `set X=... && ...` qiymat oxiriga
  // bo'sh joy qo'shadi.
  const [before, after] = ['set "NETSCHOOL_ENROLL_TOKEN=', `"\n${SETUP} --hub ${location.origin}`];
  const command = (token: string) => `${before}${token}${after}`;
  const download = () => {
    const csv = enrollmentsCsv(
      props.list.map((e) => ({ token: e.token, room: props.room(e.roomId), expiresAt: e.expiresAt })),
    );
    save('enrollment-tokens.csv', csv, 'text/csv;charset=utf-8');
  };
  return (
    <SecretOnce title={t('tokens.ready')} onClose={props.onClose}>
      <ol className="flex flex-col gap-5">
        <Step n={1} text={t('tokens.step.folder', { folder: FOLDER })} />
        <Step n={2} text={t('tokens.step.admin')}>
          <Copyable command text={`cd /d "${FOLDER}"`} />
        </Step>
        <Step n={3} text={t(many ? 'tokens.step.runEach' : 'tokens.step.run')}>
          <ul className="flex max-h-[45dvh] flex-col gap-4 overflow-y-auto">
            {props.list.map((e, i) => (
              <li key={e.id} className="flex flex-col gap-1.5">
                {many && <p className="text-sm font-semibold">{t('tokens.pc', { n: i + 1 })}</p>}
                <Copyable command testId="enroll-command" text={command(e.token)} label={t('tokens.copyCommand')}>
                  {before}
                  <code className="font-bold">{e.token}</code>
                  {after}
                </Copyable>
              </li>
            ))}
          </ul>
          <p className="text-sm text-muted-foreground">{t('tokens.ca')}</p>
        </Step>
      </ol>
      <p>{t('tokens.done')}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <CopyButton text={props.list.map((e) => e.token).join('\n')} label={t('tokens.copyAll')} />
        <Button variant="secondary" size="sm" onClick={download}>
          <Download />
          {t('tokens.csv')}
        </Button>
      </div>
    </SecretOnce>
  );
}
