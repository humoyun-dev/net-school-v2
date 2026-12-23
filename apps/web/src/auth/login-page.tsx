import { loginResponseSchema } from '@netschool/contracts';
import { type FormEvent, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { AuthField, AuthLayout } from './auth-layout.tsx';
import { safeNext } from './safe-next.ts';

export function LoginPage(props: { onSignedIn: () => void | Promise<void> }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await api.send('POST', '/api/v1/auth/login', { username, password }, loginResponseSchema);
      await props.onSignedIn();
      navigate(res.user.mustChangePassword ? '/password' : safeNext(params.get('next')), { replace: true });
    } catch (err) {
      setError(err instanceof ApiFailure && err.status === 401 ? t('login.failed') : errorText(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthLayout
      title={t('login.title')}
      error={error}
      submitLabel={t('login.submit')}
      pending={pending}
      onSubmit={submit}
      footer={t('login.help')}
    >
      <AuthField
        label={t('login.username')}
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        autoFocus
        value={username}
        onChange={(e) => setUsername(e.target.value)}
      />
      <AuthField
        label={t('login.password')}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
    </AuthLayout>
  );
}
