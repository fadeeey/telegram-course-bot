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
const orderAction = /^(?:provider|pay|activate)-(parent|athlete):([a-f0-9-]{36})(?::|$)/;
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
          !['consent','offer'].includes(kind) || typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(value)))) return;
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

export function createBetaLegalFlow(store, { legalDocuments, ownerIds, username, additionalTester, family, rulesText }) {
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

  // The earlier combined decision contains neither the optional choice nor the recipient.
  // Leave its audit records intact, but never resume an old unscoped confirmation.
  migrate(store, 'legal-beta-3', `
    DELETE FROM learning_beta_legal_pending;
    CREATE TABLE beta_choices(
      account_id INTEGER NOT NULL, purpose TEXT NOT NULL, scope TEXT NOT NULL,
      revision TEXT NOT NULL, allowed INTEGER NOT NULL, decided_at INTEGER NOT NULL,
      PRIMARY KEY(account_id,purpose,scope)
    ) STRICT;
    CREATE TABLE beta_guest_names(request_id TEXT PRIMARY KEY REFERENCES family_requests(id) ON DELETE CASCADE,name TEXT NOT NULL) STRICT;
    CREATE TRIGGER beta_clear_invite_name AFTER UPDATE OF status ON family_invites WHEN NEW.status <> 'open'
      BEGIN DELETE FROM beta_guest_names WHERE request_id IN (SELECT id FROM family_requests WHERE invite_id=NEW.id); END;
    CREATE TABLE beta_steps(account_id INTEGER PRIMARY KEY, nonce TEXT NOT NULL, purpose TEXT NOT NULL,
      revision TEXT NOT NULL, action TEXT NOT NULL, input TEXT, expires_at INTEGER NOT NULL) STRICT;`);
  const eligible = id => ownerIds.has(id) || (additionalTester !== undefined && id === additionalTester);
  const section = (bundle, index) => {
    const body = bundle.documents.consent;
    const sections = body.split(/^## (?=\d+\. )/m);
    return sections[index]?.trim() || body;
  };
  const revisions = bundle => ({
    privacy: digest(['privacy', bundle.documents.privacy]),
    profile: digest(['profile', section(bundle, 1)]),
    rules: digest(['rules', rulesText]),
    family: digest(['family', section(bundle, 2)]),
    offer: digest(['offer', bundle.versions?.offer, bundle.documents.offer]),
  });
  const choice = (id, purpose, rev, scope = '') => store.one(
    'SELECT allowed FROM beta_choices WHERE account_id=? AND purpose=? AND revision=? AND scope=?',
    id, purpose, rev[purpose], scope)?.allowed;
  const ready = (id, rev) => choice(id,'privacy',rev) && choice(id,'rules',rev);
  const scopeOf = o => [o.id,o.buyer_role,o.amount,o.snapshot].join(':');
  const invitationLabel = id => 'Приглашение № ' + digest(['invitation',id]).slice(0,8).toUpperCase();
  const familyScope = (invite,guest) => [invite.id,invite.buyer_id,guest,invite.role].join(':');
  function mayIdentify(guest,invite) {
    const bundle=legalDocuments();
    if (!eligible(guest) || bundle?.status !== 'draft') return false;
    const rev = revisions(bundle);
    return ready(guest,rev) && choice(guest,'family',rev,familyScope(invite,guest)) === 1;
  }
  function canIssue(id) {
    const bundle = legalDocuments(), order = store.pendingOrder(id);
    if (!eligible(id) || bundle?.status !== 'draft' || !order) return false;
    const rev = revisions(bundle);
    return Boolean(choice(id,'privacy',rev) && choice(id,'offer',rev,scopeOf(order)));
  }
  function personal(id) {
    if (!eligible(id)) return true;
    const bundle = legalDocuments();
    return bundle?.status === 'draft' && choice(id,'profile',revisions(bundle)) === 1;
  }
  function route(id, action, input, context, verifiedCode = false) {
    if (action.startsWith('telegram:')) return;
    if (!eligible(id)) {
      if (action === 'child-start' || /^family-(reissue|confirm):/.test(action)) return screen('Приглашение недоступно для этого аккаунта.',[button('На главную','start')]);
      return;
    }
    const unavailable = () => screen('Документы сейчас недоступны.', [button('На главную', 'start')]);
    if (context.chatType !== 'private' || context.chat?.type !== 'private' || context.chat.id !== id ||
        (context.user && (context.user.id !== id || context.user.is_bot))) return unavailable();
    const material = action === 'documents' || action.startsWith('legal-beta:');
    const form = action === 'input' && store.one('SELECT kind,data FROM learning_forms WHERE account_id=? AND expires_at>?', id,store.now());
    // Free text (even a plausible name) cannot stand in for the explicit profile decision.
    if (action === 'input' && !form) {
      const pending = store.one("SELECT input FROM beta_steps WHERE account_id=? AND action='start' AND purpose='profile' AND expires_at>?",id,store.now());
      if (pending) return route(id,'start',pending.input,context);
    }
    const entering = action === 'start' || action === 'demo' || action === 'demo:about' || !store.account(id);
    const profile = ['account-name','profile:name','profile:preferred'].includes(action) ||
      ['account-name','onboarding-name','profile:name','profile:preferred'].includes(form?.kind);
    const joining = action === 'child-start' || action.startsWith('family-reissue:') || action.startsWith('family-confirm:');
    if (!material && !entering && !joining && !profile && !orderAction.test(action) && form?.kind !== 'payment-contact') return;
    const bundle = legalDocuments();
    if (bundle?.status !== 'draft') return unavailable();
    const bodies = Object.keys(titles).map(key => bundle.documents[key]);
    const tag = digest([bundle.version, ...bodies]).slice(0, 20);
    const previousTag = digest([2, bundle.version, ...bodies]).slice(0, 20);
    const linksFor = (text, links) => Object.entries(links).map(([key, title]) => ({
      type: 'text_link', offset: text.lastIndexOf(title), length: title.length,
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

    const rev = revisions(bundle);
    const stale = () => screen('Подтверждение устарело. Откройте актуальный экран.', [button('На главную','start')]);
    const expired = () => screen('Приглашение или код недействительны. Попросите обновить их.', [button('На главную','start')]);
    if (action === 'start' || action === 'child-start') store.run('DELETE FROM beta_steps WHERE account_id=?',id);
    const mark = /^legal-beta:(confirm|decline):([a-f0-9]{24})$/.exec(action);
    let step;
    if (mark) {
      step = store.one('SELECT * FROM beta_steps WHERE account_id=? AND nonce=? AND expires_at>?',id,mark[2],store.now());
      if (!step) return stale();
      store.run('DELETE FROM beta_steps WHERE account_id=?',id);
      action = step.action;
      input = step.input ?? undefined;
    } else if (material) return stale();
    if (form?.kind === 'payment-contact') {
      const payment = JSON.parse(form.data);
      action = 'provider-' + payment.role + ':' + payment.orderId;
    } else if (form && profile) action = form.kind.startsWith('profile:') ? 'profile:name' : 'account-name';

    let invitation, guest, order, scope = '';
    const isGuest = action === 'child-start' || action.startsWith('family-reissue:');
    const isBuyer = action.startsWith('family-confirm:');
    if (isBuyer && !step && !verifiedCode) return stale();
    if (isGuest || isBuyer) {
      if (action === 'child-start') {
        invitation = step ? family.invitationById(input) : family.invitationByToken(input);
        if (!invitation) return expired();
        input = invitation.id;
        guest = id;
      } else {
        const [,rid,version] = action.split(':');
        const request = store.one('SELECT * FROM family_requests WHERE id=?',rid);
        if (!request || request.status !== 'pending' || (isGuest && request.account_id !== id)) return expired();
        invitation = family.invitationById(request.invite_id);
        guest = request.account_id;
        if (isBuyer && (invitation?.buyer_id !== id || request.version !== Number(version) ||
            request.verified_version !== request.version || request.expires_at <= store.now())) return expired();
      }
      if (!invitation || guest === invitation.buyer_id) return expired();
      if (family.access(guest)?.id === invitation.enrollment_id && family.access(guest)?.role === invitation.role)
        return screen('Курс уже подключён.',[button('🏠 На главную','course')]);
      if (!family.invitationAvailable(invitation,guest)) return expired();
      scope = familyScope(invitation,guest);
      if (isBuyer && (!eligible(guest) || !ready(guest,rev) || !choice(guest,'family',rev,scope))) return expired();
    }
    const match = orderAction.exec(action);
    if (match) {
      order = store.pendingOrder(id);
      if (!order || order.id !== match[2] || order.buyer_role !== match[1] ||
          (order.amount === 0) !== action.startsWith('activate-')) return step ? stale() : undefined;
      scope = scopeOf(order);
    }
    const modifying = ['account-name','profile:name','profile:preferred'].includes(action);
    const firstName = action === 'start' && !family.access(id) &&
      !store.one('SELECT 1 FROM learning_address WHERE account_id=?',id) && choice(id,'profile',rev) == null;
    const required = [firstName ? 'profile' : 'privacy'];
    if (modifying) required.push('profile');
    if (isGuest || action === 'demo' || action === 'demo:about') required.push('rules');
    if (invitation) required.push('family');
    if (order) required.push('offer');
    for (const purpose of required) {
      const target = ['family','offer'].includes(purpose) ? scope : '';
      const previous = choice(id,purpose,rev,target);
      if (previous) continue;
      const revision = digest(firstName ? [purpose,rev.profile,rev.privacy,action] : [purpose,rev[purpose],target,action]);
      if (step?.purpose === purpose && step.revision === revision) {
        const yes = mark[1] === 'confirm';
        if (!yes && purpose !== 'profile') {
          return screen(purpose === 'family' ? 'Семейная связь не создана.' : 'Действие отменено.',[button('На главную','start')]);
        }
        store.run('INSERT OR REPLACE INTO beta_choices VALUES(?,?,?,?,?,?)',id,purpose,target,rev[purpose],Number(yes),store.now());
        // The policy was presented alongside the choice. Neither link grants permission.
        if (firstName && !choice(id,'privacy',rev)) {
          store.run('INSERT OR REPLACE INTO beta_choices VALUES(?,?,?,?,?,?)',id,'privacy','',rev.privacy,1,store.now());
        }
        if (!yes && purpose === 'profile') {
          store.run('UPDATE learning_address SET address=NULL,completed=1 WHERE account_id=?',id);
          store.run("DELETE FROM learning_forms WHERE account_id=? AND kind IN ('onboarding-name','account-name','profile:name','profile:preferred')",id);
        }
        if (!yes && modifying) return screen('Персонализация отключена. Доступ к курсу сохранён.',[button('Настройки','settings')]);
        if (purpose === 'offer' && order.amount === 0) return { resume: {action:'order-view:' + order.id} };
        continue;
      }
      const nonce = randomBytes(12).toString('hex');
      const savedInput = action === 'child-start' || (action === 'start' && /^src_[a-z0-9_-]{1,48}$/i.test(input ?? '')) ? input : null;
      store.run('INSERT OR REPLACE INTO beta_steps VALUES(?,?,?,?,?,?,?)',id,nonce,purpose,revision,action,savedInput,
        Math.min(store.now()+20*60_000,invitation?.expires_at ?? Infinity,order?.expires_at ?? Infinity));
      let text, confirm, links = {}, decline;
      if (purpose === 'privacy' || purpose === 'profile') {
        text = 'Персональные данные\n\nОзнакомьтесь с политикой обработки персональных данных и отдельным согласием на обработку персональных данных.';
        links = {privacy:'политикой обработки персональных данных',consent:'отдельным согласием на обработку персональных данных'};
        confirm = 'Продолжить';
        if (purpose === 'profile') {
          text += '\n\n👋 Как тебя зовут? Если разрешишь вести и персонализировать профиль по разделу 1 согласия, бот сможет обращаться к тебе по имени. Этот шаг можно пропустить. Курс останется доступным.';
          confirm = 'Разрешаю и укажу имя';
          decline = 'Пропустить';
        }
      } else if (purpose === 'rules') {
        text = rulesText;
        confirm = 'Принимаю правила курса';
      } else if (purpose === 'family') {
        const role = invitation.role === 'parent' ? 'родитель' : 'спортсмен';
        const buyerRole = invitation.role === 'parent' ? 'спортсмен' : 'родитель';
        let recipient;
        if (isBuyer) {
          const rid = action.split(':')[1];
          const name = store.one('SELECT name FROM beta_guest_names WHERE request_id=?',rid)?.name || 'Имя не указано';
          store.run('DELETE FROM beta_guest_names WHERE request_id=?',rid);
          recipient = 'Проверьте аккаунт «' + name + '» (Telegram ID: ' + guest + '). Роль: ' + role + '.\n\nЭтот участник';
        } else {
          recipient = 'Роль покупателя: ' + buyerRole + '. Сверьте номер приглашения с покупателем.\n\nПокупатель';
        }
        text = 'Семейный доступ\n' + invitationLabel(invitation.id) + '\n\n' + recipient +
          ' увидит общий профиль и прогресс, включая ранее пройденные материалы, статусы заданий, отметки о привычках, даты и время этих действий. Переписка с поддержкой и платёжные контакты останутся закрытыми.' +
          (isBuyer ? '' : '\n\nПередайте код лично только выбранному покупателю. После ввода кода он увидит ваше имя и Telegram ID для проверки.') + '\n\nСм. раздел 2 документа «Отдельные согласия». Код не подтверждает полномочия представителя.';
        links = {consent:'Отдельные согласия'};
        confirm = isBuyer ? 'Разрешаю доступ и подтверждаю связь' : 'Разрешаю семейный доступ';
        decline = 'Не подключать';
      } else {
        text = 'Условия участия\n\n' + (order.amount === 0 ? 'Перед бесплатной активацией' : 'Перед оплатой') +
          ' ознакомьтесь с договором-офертой и подтвердите принятие его условий.';
        links = {offer:'договором-офертой'};
        confirm = 'Принимаю условия';
      }
      const rows = [[{text:confirm,callback_data:'legal-beta:confirm:'+nonce}]];
      if (decline) rows.push([{text:decline,callback_data:'legal-beta:decline:'+nonce}]);
      return {text,entities:linksFor(text,links),link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:rows}};
    }
    if (action === 'child-start') return {resume:{action,input:{inviteId:invitation.id}}};
    if (step) return {resume:{action,input}};
  }
  const rulesAccepted = id => eligible(id) && choice(id,'rules',{rules:digest(['rules',rulesText])}) === 1;
  return {route,canIssue,personal,eligible,rulesAccepted,mayIdentify,invitationLabel};
}
