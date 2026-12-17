import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { button, migrate, screen } from './ui.mjs';

const titles = {
  offer: 'Договор-оферта',
  privacy: 'Политика обработки персональных данных',
  consent: 'Согласие на обработку персональных данных',
};
const mockActions = [
  { id: 'privacy', bit: 1, label: 'Ознакомился с политикой' },
  { id: 'consent', bit: 2, label: 'Согласен на обработку персональных данных' },
  { id: 'offer', bit: 4, label: 'Принимаю оферту' },
];
const maxBytes = 128 * 1024;
const invalidText = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd]/u;

function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? parsed : NaN;
}

function readBundle(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return;
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size) return;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function createLegalDocuments(contract, contractFile, now = Date.now) {
  const draft = contract?.environment === 'staging';
  if ((!draft && contract?.environment !== 'production') || !isAbsolute(contractFile ?? '')) return;
  const path = join(dirname(contractFile), draft ? 'legal-drafts.json' : 'legal-approved.json');

  const load = () => {
    const bundle = readBundle(path);
    if (bundle?.format !== 1 || bundle.status !== (draft ? 'draft' : 'approved') ||
        typeof bundle.version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(bundle.version)) return;
    if (!draft) {
      const start = dateValue(bundle.effectiveFrom);
      const end = dateValue(bundle.validUntil);
      const time = now();
      if (!Number.isFinite(start) || !Number.isFinite(end) || !(start <= time && time < end)) return;
    }
    for (const id of Object.keys(titles)) {
      const body = bundle.documents?.[id];
      if (typeof body !== 'string' || !body.trim() || body.length > 20000 || invalidText.test(body)) return;
      if (!draft && (/\b(?:TODO|TBD)\b|\[[А-ЯЁ0-9 /,:–-]{3,}\]/u.test(body) ||
          /черновик для согласования|черновик отдельного документа|не публиковать до/iu.test(body))) return;
    }
    return bundle;
  };
  return Object.assign(load, { draft });
}

function pagesFor(body) {
  const pages = [];
  let rest = body.trim();
  while (rest.length > 3000) {
    const text = rest.slice(0, 3000);
    const paragraph = text.lastIndexOf('\n\n');
    const space = text.lastIndexOf(' ');
    let end = paragraph >= 1500 ? paragraph : space >= 1500 ? space : text.length;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    pages.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  pages.push(rest);
  return pages;
}

export function legalScreen(bundle, action, { betaRoot } = {}) {
  const root = betaRoot ?? 'legal';
  const back = button('Назад', 'help');
  const status = 'Документы курса';
  if (!bundle || bundle.status !== (betaRoot ? 'draft' : 'approved')) {
    return screen('Актуальные документы сейчас недоступны.', [back]);
  }
  const version = 'Версия ' + bundle.version + (betaRoot ? '' : ' · действует с ' + bundle.effectiveFrom);
  if (action === root) {
    return screen(status + '\n\n' + version,
      ...Object.entries(titles).map(([id, title]) => [button(title, root + ':' + id + ':1')]), [back]);
  }
  const [, id, raw] = /^([a-z]+):([1-9]\d?)$/.exec(action.slice(root.length + 1)) ?? [];
  const index = raw === undefined ? -1 : Number(raw) - 1;
  const doc = Object.hasOwn(titles, id) && index >= 0 ? pagesFor(bundle.documents[id]) : [];
  const all = button('⬅️ К документам', root);
  if (!doc[index]) return screen('Страница недоступна. Откройте список документов.', [all]);
  const nav = [];
  if (index > 0) nav.push(button('⬅️ Предыдущая', root + ':' + id + ':' + index));
  if (index + 1 < doc.length) nav.push(button('Далее ➡️', root + ':' + id + ':' + (index + 2)));
  const mockAction = betaRoot && index === doc.length - 1 && mockActions.find(item => item.id === id);
  const mark = mockAction && [button(mockAction.label, betaRoot + ':mark:' + id)];
  return {
    ...screen(status + '\n\n' + titles[id] + ' · ' + (index + 1) + '/' + doc.length + '\n' + version + '\n\n' + doc[index], nav, mark, [all]),
    link_preview_options: { is_disabled: true },
  };
}

export function createBetaLegalFlow(store, { legalDocuments, ownerIds }) {
  if (legalDocuments?.draft !== true) return;
  migrate(store, 'legal-beta-1', `CREATE TABLE learning_legal_beta (
    owner_id INTEGER NOT NULL,
    revision TEXT NOT NULL,
    flags INTEGER NOT NULL CHECK(flags BETWEEN 0 AND 7),
    continued INTEGER NOT NULL DEFAULT 0 CHECK(continued IN (0,1)),
    PRIMARY KEY(owner_id,revision)
  ) STRICT;`);

  return (id, action, input, context) => {
    const initial = action === 'start' && !input;
    const mock = action.startsWith('legal-beta:');
    if (!initial && !mock) return;
    const allowed = ownerIds.has(id) && context.chatType === 'private' &&
      context.chat?.type === 'private' && context.chat.id === id;
    const unavailable = () => screen('Документы сейчас недоступны.', [button('На главную', 'start')]);
    if (!allowed) return mock ? unavailable() : undefined;
    const bundle = legalDocuments();
    if (bundle?.status !== 'draft') return mock ? unavailable() : undefined;
    const revision = createHash('sha256').update(JSON.stringify([bundle.version, ...Object.keys(titles).map(key => bundle.documents[key])])).digest('hex');
    const root = 'legal-beta:' + revision.slice(0, 20);
    const state = store.one('SELECT flags,continued FROM learning_legal_beta WHERE owner_id=? AND revision=?', id, revision);
    if (state?.continued) return mock ? unavailable() : undefined;
    if (mock && action !== root && !action.startsWith(root + ':')) return unavailable();
    const flags = state?.flags ?? 0;
    const progress = (value) => screen('Документы курса\n\nОзнакомьтесь с документами, чтобы продолжить.',
      ...mockActions.map(item => [button((value & item.bit ? '✓ ' : '📄 ') + titles[item.id], root + ':' + item.id + ':1')]),
      value === 7 && [button('Продолжить', root + ':continue', 'primary')]);
    if (initial || action === root) return progress(flags);
    if (action === root + ':continue') {
      if (flags !== 7) return progress(flags);
      store.run('UPDATE learning_legal_beta SET continued=1 WHERE owner_id=? AND revision=?', id, revision);
      return { resumeStart: true };
    }
    const mark = mockActions.find(item => action === root + ':mark:' + item.id);
    if (mark) {
      store.run(`INSERT INTO learning_legal_beta (owner_id,revision,flags) VALUES(?,?,?)
        ON CONFLICT(owner_id,revision) DO UPDATE SET flags=flags | excluded.flags`, id, revision, mark.bit);
      return progress(flags | mark.bit);
    }
    return legalScreen(bundle, action, { betaRoot: root });
  };
}
