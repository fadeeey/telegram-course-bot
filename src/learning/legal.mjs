import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { button, migrate, screen } from './ui.mjs';

const titles = {
  offer: 'Договор-оферта',
  privacy: 'Политика обработки персональных данных',
  consent: 'Согласие на обработку персональных данных',
};
const betaBot = 'MyCourseTestRoomBot';
const betaDocumentOrder = ['privacy', 'consent', 'offer'];
const layouts = {
  consent: {
    text: 'Персональные данные\n\nДля продолжения ознакомьтесь с политикой обработки персональных данных и согласием на обработку персональных данных.',
    links: { privacy: 'политикой обработки персональных данных', consent: 'согласием на обработку персональных данных' },
    confirm: 'Согласен',
  },
  offer: {
    text: 'Условия участия\n\nПеред оплатой ознакомьтесь с договором-офертой и подтвердите принятие его условий.',
    links: { offer: 'договором-офертой' },
    confirm: 'Принимаю условия',
  },
};
const orderAction = /^(?:buy-role|provider-parent|provider-athlete|pay|pay-adult|pay-parent|pay-athlete|activate-parent|activate-athlete):([a-f0-9-]{36})(?::|$)/i;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
    if (draft && bundle.versions !== undefined && (!bundle.versions || typeof bundle.versions !== 'object' ||
        Array.isArray(bundle.versions) || Object.entries(bundle.versions).some(([kind, value]) =>
          !Object.hasOwn(layouts, kind) || typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(value)))) return;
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

export function legalScreen(bundle, action) {
  const settings = action === 'legal-settings' || action.startsWith('legal-settings:');
  const root = settings ? 'legal-settings' : 'legal';
  const back = button('Назад', settings ? 'settings-course' : 'help');
  const status = 'Документы курса';
  if (bundle?.status !== 'approved') {
    return screen('📄 Документы курса\n\nДокументы сейчас недоступны. После публикации их можно будет открыть здесь.', [back]);
  }
  const version = 'Версия ' + bundle.version + ' · действует с ' + bundle.effectiveFrom;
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
  return {
    ...screen(status + '\n\n' + titles[id] + ' · ' + (index + 1) + '/' + doc.length + '\n' + version + '\n\n' + doc[index], nav, [all]),
    link_preview_options: { is_disabled: true },
  };
}

function documentVersion(bundle, kind) {
  const keys = Object.keys(layouts[kind].links);
  const declared = bundle.versions?.[kind];
  const revision = digest([kind, declared ?? null, ...keys.map(key => bundle.documents[key])]);
  return { revision, version: declared ?? 'sha256:' + revision };
}

export function createBetaLegalFlow(store, { legalDocuments, ownerIds, username, additionalTester }) {
  if (legalDocuments?.draft !== true || username?.toLowerCase() !== betaBot.toLowerCase()) return;
  migrate(store, 'legal-beta-2', `
    CREATE TABLE learning_beta_assent (
      account_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('consent','offer')),
      revision TEXT NOT NULL, version TEXT NOT NULL, accepted_at INTEGER NOT NULL,
      PRIMARY KEY(account_id,kind,revision)
    ) STRICT;
    CREATE TABLE learning_beta_legal_pending (
      account_id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('consent','offer')),
      revision TEXT NOT NULL, nonce TEXT NOT NULL, action TEXT NOT NULL, input TEXT, expires_at INTEGER NOT NULL
    ) STRICT;`);

  const accepted = (id, kind, bundle) => bundle?.status === 'draft' &&
    Boolean(store.one('SELECT 1 FROM learning_beta_assent WHERE account_id=? AND kind=? AND revision=?',
      id, kind, documentVersion(bundle, kind).revision));
  const eligible = id => ownerIds.has(id) || (additionalTester !== undefined && id === additionalTester);
  const canIssue = id => {
    if (!eligible(id)) return false;
    const bundle = legalDocuments();
    return accepted(id, 'consent', bundle) && accepted(id, 'offer', bundle);
  };

  function route(id, action, input, context) {
    if (!eligible(id)) return;
    const privateChat = context.chatType === 'private' && context.chat?.type === 'private' && context.chat.id === id;
    const command = action === 'documents' || action.startsWith('legal-beta:');
    const orderId = orderAction.exec(action)?.[1];
    const form = action === 'input' && store.one('SELECT kind,data FROM learning_forms WHERE account_id=? AND expires_at>?',
      id, store.now());
    const paid = orderId && store.one("SELECT 1 FROM orders WHERE id=? AND buyer_id=? AND status='paid'", orderId, id);
    const purchase = !paid && (orderId || action === 'checkout' || action === 'promo' || action.startsWith('promo-order:') ||
      ['payment-contact', 'promo'].includes(form?.kind));
    const registration = !action.startsWith('telegram:') && (action === 'start' || action === 'account-name' ||
      form?.kind === 'onboarding-name' || !store.account(id));
    if (!command && !purchase && !registration) return;
    const unavailable = () => screen('Документы сейчас недоступны.', [button('На главную', 'start')]);
    if (!privateChat) return unavailable();

    const bundle = legalDocuments();
    if (bundle?.status !== 'draft') return unavailable();
    const bodies = Object.keys(titles).map(key => bundle.documents[key]);
    const tag = digest([bundle.version, ...bodies]).slice(0, 20);
    const previousTag = digest([2, bundle.version, ...bodies]).slice(0, 20);
    const linksFor = (text, links) => Object.entries(links).map(([key, title]) => ({
      type: 'text_link', offset: text.indexOf(title), length: title.length,
      url: `https://t.me/${betaBot}?start=legal_beta_${tag}_${key}`,
    }));
    const doc = /^legal-beta:([a-f0-9]{20}):document:(privacy|consent|offer)$/.exec(action);
    if (doc || action === 'legal-beta:files') {
      if (doc && ![tag, previousTag].includes(doc[1])) return unavailable();
      return { legalFiles: (doc ? [doc[2]] : betaDocumentOrder).map(key => ({ title: titles[key], text: bundle.documents[key] })) };
    }
    if (action === 'documents') {
      const links = Object.fromEntries(betaDocumentOrder.map(key => [key, titles[key]]));
      const text = 'Документы курса\n\n' + Object.values(links).join('\n');
      return { ...screen(text, [button('📎 Открыть документы', 'legal-beta:files')]),
        entities: linksFor(text, links), link_preview_options: { is_disabled: true } };
    }

    const mark = /^legal-beta:confirm:([a-f0-9]{24})$/.exec(action);
    if (mark) {
      const pending = store.one('SELECT * FROM learning_beta_legal_pending WHERE account_id=? AND nonce=? AND expires_at>?',
        id, mark[1], store.now());
      if (!pending) return unavailable();
      const { revision, version } = documentVersion(bundle, pending.kind);
      if (pending.revision !== revision) {
        store.run('DELETE FROM learning_beta_legal_pending WHERE account_id=?', id);
        return route(id, pending.action, pending.input, context) ?? unavailable();
      }
      store.run('INSERT OR IGNORE INTO learning_beta_assent VALUES (?,?,?,?,?)', id, pending.kind, revision, version, store.now());
      store.run('DELETE FROM learning_beta_legal_pending WHERE account_id=?', id);
      return { resume: { action: pending.action, input: pending.input ?? undefined } };
    }
    if (command) return unavailable();

    const kind = !accepted(id, 'consent', bundle) ? 'consent'
      : purchase && !accepted(id, 'offer', bundle) ? 'offer' : undefined;
    if (!kind) return;
    // Prompt again through the normal route instead of storing an unconfirmed contact or promo code.
    let resumeAction = action;
    if (form?.kind === 'payment-contact') {
      const payment = JSON.parse(form.data);
      resumeAction = 'provider-' + payment.role + ':' + payment.orderId;
    } else if (form?.kind === 'promo') {
      const promo = JSON.parse(form.data);
      resumeAction = promo.orderId ? 'promo-order:' + promo.orderId : 'promo';
    } else if (form?.kind === 'onboarding-name') {
      resumeAction = 'account-name';
    }
    const resumeInput = resumeAction === 'start' && /^src_[a-z0-9_-]{1,48}$/i.test(input ?? '') ? input : null;
    const nonce = randomBytes(12).toString('hex');
    const { revision } = documentVersion(bundle, kind);
    store.run(`INSERT INTO learning_beta_legal_pending VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET kind=excluded.kind, revision=excluded.revision, nonce=excluded.nonce,
      action=excluded.action, input=excluded.input, expires_at=excluded.expires_at`,
    id, kind, revision, nonce, resumeAction, resumeInput, store.now() + 20 * 60_000);
    const { text, links, confirm } = layouts[kind];
    return { text, entities: linksFor(text, links), link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: confirm, callback_data: 'legal-beta:confirm:' + nonce }]] } };
  }
  return { route, canIssue };
}
