'use client';
import { type SubmitEvent, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight, LockKeyhole } from 'lucide-react';
import { useLanguage } from '@/components/language-switch';
import { t } from '@/lib/language';

export default function LoginForm() {
  useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    const unavailable = 'Најавата моментално не е достапна.';
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: fields.get('username'), password: fields.get('password') }),
      });
      const result = await response.json();
      if (response.ok && result?.ok === true) {
        window.location.assign('/');
        return;
      }
      setError(typeof result?.error === 'string' && result.error ? result.error : unavailable);
    } catch {
      setError(unavailable);
    }
    setBusy(false);
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <Link href="/login" className="brand brand-with-logo">
          <span className="brand-logo"><Image unoptimized src="/zis-solar-logo-display.webp" alt="ZIS Solar" width={120} height={178} /></span>
        </Link>
        <div className="eyebrow">{t('ВАШАТА ЕНЕРГИЈА. ВАШИОТ ПРИХОД.')}</div>
        <h1>{t('Добредојдовте.')}</h1>
        <p>{t('Најавете се за преглед на производството, MEMO цените и приходот на вашата централа.')}</p>
        <form className="solar-form" onSubmit={signIn}>
          <label>{t('Е-пошта')}<input type="email" name="username" autoComplete="username" required maxLength={100} /></label>
          <label>{t('Лозинка')}<input name="password" type="password" autoComplete="current-password" required maxLength={128} /></label>
          {error && <p className="negative" role="alert">{t(error)}</p>}
          <button className="button" disabled={busy}>
            {t(busy ? 'Се најавувате…' : 'Најави се')}<ArrowRight size={18} />
          </button>
        </form>
        <div className="login-footer"><LockKeyhole size={16} />{t('Приватен пристап до ZIS Solar')}</div>
      </section>
      <div className="login-art" aria-hidden="true">
        <span>{t('Секој сончев час')}<br />{t('има своја вредност.')}</span><div className="solar-orbit" />
      </div>
    </main>
  );
}
