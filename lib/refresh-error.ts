import translations from './translations.json' with {type:'json'};

type Provider = 'Huawei' | 'MEMO';

// Old snapshots and sync runs may contain the original browser/Node error text.
export function refreshErrorMessage(error: unknown, provider?: Provider) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || /\btime(?:d\s*out|out)\b/i.test(message)) {
    if (provider === 'MEMO') return 'MEMO не одговори навреме.';
    if (provider === 'Huawei') return 'Huawei не одговори навреме.';
    return 'Освежувањето не заврши навреме.';
  }
  if (Object.hasOwn(translations, message) || /^Huawei не го исполни барањето \(код \d+\)\.$/.test(message)) {
    return message;
  }
  if (provider === 'MEMO') return 'Неуспешно преземање на MEMO цени.';
  if (provider === 'Huawei') return 'Неуспешно Huawei преземање.';
  if (/^(failed to fetch|fetch failed|load failed|networkerror when attempting to fetch resource\.?)$/i.test(message)) {
    return 'Врската не успеа. Обидете се повторно.';
  }
  return 'Освежувањето не успеа.';
}
