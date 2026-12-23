import { CircleCheck } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { cn } from '../ui/cn.ts';
import { AuthField, AuthLayout } from './auth-layout.tsx';

const MIN_LENGTH = 12;

export function PasswordPage(props: { onChanged: () => void | Promise<void> }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const navigate = useNavigate();
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (newPassword.length < MIN_LENGTH) {
      setError(t('password.tooShort'));
      return;
    }
    setPending(true);
    setError(null);
    try {
      await api.send('POST', '/api/v1/auth/password', { currentPassword, newPassword }, null, { noAuthRedirect: true });
      await props.onChanged();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiFailure && err.status === 401 ? t('password.wrongCurrent') : errorText(err));
    } finally {
      setPending(false);
    }
  }

  const longEnough = newPassword.length >= MIN_LENGTH;
  return (
    <AuthLayout
      title={t('password.title')}
      intro={t('password.intro')}
      error={error}
      submitLabel={t('password.submit')}
      pending={pending}
      onSubmit={submit}
    >
      <AuthField
        label={t('password.current')}
        hint={t('password.currentHint')}
        type="password"
        autoComplete="current-password"
        autoFocus
        value={currentPassword}
        onChange={(e) => setCurrent(e.target.value)}
      />
      {/* minLength yo'q: brauzer o'z tilida to'xtatmasin, xatoni forma yonida o'zimiz aytamiz. */}
      <AuthField
        label={t('password.new')}
        hint={
          <span className={cn('flex gap-1.5', longEnough && 'text-success')}>
            {longEnough && <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0" />}
            {t('password.rule')}
          </span>
        }
        type="password"
        autoComplete="new-password"
        value={newPassword}
        onChange={(e) => setNew(e.target.value)}
      />
    </AuthLayout>
  );
}
