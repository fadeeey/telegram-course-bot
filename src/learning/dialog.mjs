import { parentDeclaration } from "./family-progress-ui.mjs";
import { purchaseReminderSeries } from "./purchase-reminders.mjs";
import { blockAnnouncement } from "./notice-copy.mjs";
import { learningLessons } from "./config.mjs";
const courseTitle = "Психология в горных лыжах";
const introduction = `Привет! Я Нина Соснина ⛷️ Много лет я занималась горными лыжами и выступала на соревнованиях. Мне знакома мысль «А если я ошибусь?», которая приходит в голову в стартовом домике.

📚 Я создала курс «Психология в горных лыжах» для спортсменов 12–18 лет и их родителей. Внутри шесть коротких видео и упражнения, которые можно попробовать на ближайшей тренировке. Будем разбираться, как справляться с волнением перед стартом, возвращать внимание к трассе и после помарки выбирать, что попробовать в следующем заезде.

🤝 Если вы здесь как родитель, в курсе есть подсказки, как поддержать спортсмена до старта и после финиша без лишнего давления.

🎬 Первый урок бесплатный. Начнём с того, что тебе сейчас нравится в лыжах, а в конце ты выберешь одну небольшую цель на ближайшую тренировку.`;
const welcome = introduction + `

👋 Как тебя зовут? Напиши имя или отправь «пропустить» / /skip.`;
import { buy, button, course, help, LearningError, menu, migrate, money, requireThat, rules, screen } from "./ui.mjs";
import { normalizeName } from "./profile.mjs";

const free = button("Смотреть бесплатный урок", "demo");
const program = button("Программа", "about");
const cancel = button("Отмена", "cancel", "danger");
const backToOffer = button("Назад", "buy");
const backToOptions = button("Назад", "payment-options");
const uuid = /^[a-f0-9-]{36}$/;
const errors = {
  invalid_promo: "Промокод недействителен. Проверьте ввод или вернитесь к покупке.",
  promo_exhausted: "Лимит этого промокода исчерпан.",
  promo_rate_limit: "Слишком много попыток. Попробуйте позже.",
  provider_unresolved: "Статус предыдущего счёта уточняется. Обратитесь в поддержку, прежде чем создавать новый счёт.",
  stale_offer: "Предложение изменилось. Откройте покупку заново.",
  order_not_found: "Счёт не найден.",
  order_inactive: "Счёт уже закрыт. Вернитесь к покупке, чтобы проверить дальнейшие действия.",
  payment_conflict: "Этот платёж уже относится к другому заказу.",
  athlete_already_joined: "Курс уже открыт по семейному приглашению.",
  buyer_role_required: "Выберите, для кого покупаете курс.",
  buyer_role_changed: "Роль для этого заказа изменилась. Проверьте её перед оплатой.",
};
const roleNames = { athlete: "Спортсмен", parent: "Родитель" };
const rulesVersion = 1;
export const rulesText = `Как проходить курс 🎿

В курсе шесть уроков. Каждый состоит из видео и практического задания.

В каждом доступном блоке конспект можно открыть рядом с видео, сохранить или распечатать. Читать и заполнять его можно по желанию.

1. Посмотри видео и нажми «Я посмотрел».
2. Выполни домашнее задание и нажми «Выполнил». После этого урок будет отмечен как завершённый.
3. Следующий урок откроется через 7 дней после просмотра видео при условии, что домашнее задание выполнено.

Бот покажет дату открытия следующего урока. Если к этому моменту ты ещё не выполнил задание, следующий урок станет доступен сразу после его выполнения.

К пройденным видео и заданиям можно возвращаться в любое время.`;

export function purchaseCompleteScreen(store, member, remindersEnabled = false) {
  const reminder = remindersEnabled ? "\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках." : "";
  if (member.buyer_role === 'parent' && (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='family_links'") || !store.one('SELECT 1 FROM family_links WHERE enrollment_id=? AND active=1',member.id))) {
    return screen("Выберите, как проходить курс. Если пригласите спортсмена позже, он продолжит с сохранённого места. Вам будет доступна библиотека всех шести блоков.\n\n" + parentDeclaration,
      [button('📱 Вместе на этом телефоне','family-choose:shared','primary')],
      [button('👤 Пригласить спортсмена','family-choose:invite')], [button('📚 Открыть курс','course')], [button('✨ Как получить максимум','course-tips')], [menu]);
  }
  return screen("Что дальше?\nРоль вашего аккаунта: " + roleNames[member.buyer_role] + "." + reminder,
    [button('▶️ Открыть курс', member.buyer_role === 'athlete' ? 'block:' + store.curriculum(member.id).lessons[0].id : 'course', 'primary')],
    member.buyer_role === 'athlete' && [button('👨‍👩‍👧 Пригласить родителя','family:purchase')], [button('✨ Как получить максимум','course-tips')], [button('📄 Подтверждения','receipts'), menu]);
}

export function createLearningDialog(store, {
  handlers = [], media = new Map(), botId = 0, betaLegal, onPurchase = () => {}, onFreePurchase = () => {}, onPaymentRequest = () => {}, needsPaymentContact = () => false,
  isFamilyGuest = () => false, marketingEnabled = false, remindersEnabled = marketingEnabled, externalPayments = false, simulatedPayment = false, liveTestPayment = false, access = () => undefined,
} = {}) {
  migrate(store, "dialog-1", `
    CREATE TABLE learning_forms (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE learning_updates (
      bot_id INTEGER NOT NULL, update_id INTEGER NOT NULL, processed_at INTEGER NOT NULL,
      PRIMARY KEY(bot_id, update_id)
    ) STRICT;
  `);
  migrate(store, "onboarding-1", `
    CREATE TABLE learning_address (account_id INTEGER PRIMARY KEY REFERENCES accounts(id), address TEXT, completed INTEGER NOT NULL DEFAULT 0) STRICT;
    INSERT INTO learning_address(account_id,completed) SELECT id,1 FROM accounts;
    CREATE TABLE learning_rules_acceptance (account_id INTEGER NOT NULL REFERENCES accounts(id), enrollment_id TEXT NOT NULL REFERENCES enrollments(id), version INTEGER NOT NULL, accepted_at INTEGER NOT NULL, PRIMARY KEY(account_id,enrollment_id,version)) STRICT;
    CREATE TABLE learning_rules_pending (account_id INTEGER PRIMARY KEY REFERENCES accounts(id), enrollment_id TEXT NOT NULL REFERENCES enrollments(id), action TEXT NOT NULL) STRICT;
  `);

  const chargeWarning = "";
  const paymentHelp = externalPayments ? "\n\nОплатить курс можно банковской картой или через СБП.\n\n⚠️ Перед оплатой отключите VPN. При включённом VPN страница оплаты может работать некорректно." : "";
  const inclusions = "Шесть видеоуроков с практикой. Бессрочный доступ для одного спортсмена. Можно подключить один Telegram-аккаунт ребёнка.";
  function checkoutScreen(order, chooseRole = false) {
    const role = order.buyer_role;
    const selecting = !role || chooseRole;
    return screen((simulatedPayment ? "Тестовая оплата: деньги не списываются.\n\n" : chargeWarning) + "«" + courseTitle + "» — " + money(order.amount) + "\n" +
      (order.promo_id ? (order.category === "amd" ? "Применён промокод AMD Sports.\n" : "Применён промокод на скидку.\n") : "") +
      inclusions + "\n" +
      (selecting ? "\nДля кого вы покупаете курс?" : "\nРоль вашего аккаунта: " + roleNames[role] + ".") + (!selecting && order.amount > 0 ? paymentHelp : ""),
    selecting && [button("Я родитель, покупаю ребёнку", "buy-role:" + order.id + ":parent")],
    selecting && [button("Я спортсмен, покупаю себе", "buy-role:" + order.id + ":athlete")],
    !selecting && [button(order.amount === 0 ? "🎁 Активировать бесплатно" : externalPayments ? "Открыть счёт" : simulatedPayment ? "Подтвердить тестовую оплату" : "Подтвердить оплату", (order.amount === 0 ? "activate-" : externalPayments ? "provider-" : "pay-") + role + ":" + order.id, "success")],
    !selecting && [button("Изменить роль", "buy-role:" + order.id)],
    [button("Ввести промокод", "promo-order:" + order.id)],
    chooseRole && role && [button("Изменить вариант оплаты", "payment-options")],
    [button("Отменить счёт", "void:" + order.id, "danger")], [button("Назад", chooseRole && role ? "order-view:" + order.id : "payment-options")], [help, menu]);
  }

  function offerScreen(id, account) {
    const active = store.pendingOrder(id);
    if (active) return checkoutScreen(active);
    const offer = store.offer(id);
    return screen((simulatedPayment ? "Тестовая оплата: деньги не списываются.\n\n" : chargeWarning) + "«" + courseTitle + "»\n\nСтоимость курса — " + money(offer.amount) + "\nС промокодом AMD Sports — " + money(store.config.amdPrice) +
      "\n\n" + inclusions + "\n\nКурс можно купить себе или ребёнку." + paymentHelp,
      [button(simulatedPayment ? "Тестовая оплата" : "Оплатить", "payment-options", "primary")], [button("Пока не покупаю", "decline"), program],
      marketingEnabled && purchaseReminderSeries && account.audience !== "athlete" && [button("Напомнить о курсе", "marketing:ask")], [button("Назад", "start")], [help]);
  }

  function base({ id, action, input, form, begin, clear, account }) {
    const [route, origin] = action.split(":");
    if (["demo", "rules"].includes(route) && origin === "about") action = route;
    const enrollment = access(id);
    const mayBuy = store.purchaseEligibility(id) === "available";
    const purchaseDenied = "Этот аккаунт участвует в семейном доступе. Заказ открывается на аккаунте покупателя.";
    const purchase = mayBuy && [buy];
    if (action.startsWith("promo-order:")) {
      requireThat(mayBuy, purchaseDenied);
      const active=store.pendingOrder(id), orderId=action.slice("promo-order:".length);
      requireThat(active?.id===orderId, "Счёт устарел. Откройте актуальный заказ.");
      begin("promo",{orderId,back:"order-view:"+orderId});
      return screen("Введите промокод.\nЕсли код подойдёт, бот пересчитает сумму и обновит счёт.",[button("Назад","order-view:"+orderId)]);
    }
    switch (action) {
      case "purchase-complete": {
        const member=access(id);
        requireThat(member?.buyer_id===id && member.role!=="locked", "Покупка недоступна на этом аккаунте.");
        clear(); return purchaseCompleteScreen(store, member, remindersEnabled);
      }
      case "start":
        clear();
        return screen("⛷️ «" + courseTitle + "»", purchase, [free], [program], [rules], [help]);
      case "course":
      case "about":
        store.event("program_opened", id);
        return screen("Программа «" + courseTitle + "»\n\n" +
          (enrollment ? store.curriculum(enrollment.id).lessons : store.config.lessons).map((lesson) => lesson.title + " · " + lesson.topic + "\n" + (lesson.description || lesson.summary)).join("\n\n"),
        purchase, [button("Смотреть бесплатный урок", "demo:about")], [button("Правила курса", "rules:about")], [button("Назад", "start")]);
      case "rules":
      case "rules-settings":
        return screen(rulesText,
          action === "rules-settings" && [button("Назад", "settings-course")], action !== "rules-settings" && [button("Назад", origin === "about" ? "about" : "start")]);
      case "demo": {
        const lesson = learningLessons[0];
        const firstView = !store.one("SELECT 1 FROM events WHERE type='free_video_opened' AND account_id=? LIMIT 1", id);
        const rows = [[button("Я посмотрел", "demo_done")], [button("Назад", origin === "about" ? "about" : "start")]];
        if (!media.has(lesson.clip)) return screen("Бесплатное видео временно недоступно.", ...rows);
        store.event("free_video_opened", id);
        return { ...screen(firstView ? blockAnnouncement(lesson) : "🎬 Бесплатный урок · " + lesson.title + " · " + lesson.topic + "\n\n" + lesson.summary, ...rows), clip: lesson.clip };
      }
      case "demo_done":
        store.event("free_video_confirmed", id);
        return screen("Попробуй выбрать одну задачу на ближайшую тренировку. Например, перед заездом вспомнить один ориентир от тренера. В следующем блоке поговорим о волнении перед стартом.",
          purchase, [program], [button("Назад", "demo")], [help, menu]);
      case "buy":
        if (enrollment) return screen("Курс уже открыт для этого аккаунта.", [menu]);
        if (!mayBuy) return screen(purchaseDenied, [menu]);
        clear();
        store.event("offer_opened", id);
        return offerScreen(id, account);
      case "buyer":
        requireThat(mayBuy, purchaseDenied);
        clear();
        store.run("UPDATE accounts SET audience='adult' WHERE id=?", id);
        store.event("offer_opened", id);
        return offerScreen(id, store.account(id));
      case "athlete":
        if (!enrollment) store.run("UPDATE accounts SET audience='athlete',marketing=0 WHERE id=?", id);
        return screen("Можно начать с бесплатного урока или купить курс себе.", [free],
          purchase, [menu, help]);
      case "payment-options":
        requireThat(mayBuy, purchaseDenied);
        clear();
        return screen((simulatedPayment ? "Тестовая оплата: деньги не списываются.\n\n" : chargeWarning) + "У вас есть промокод?", [button("Ввести промокод", "promo"), button("Нет промокода", "checkout")], [backToOffer]);
      case "promo":
        requireThat(mayBuy, purchaseDenied);
        {
          const active = store.pendingOrder(id);
          begin("promo", { orderId: active?.id });
          return screen("Введите промокод." + (active ? "\nЕсли код подойдёт, бот пересчитает сумму и обновит счёт." : ""),
            [backToOptions]);
        }
      case "input":
        if (form?.kind !== "promo") return;
        requireThat(mayBuy, purchaseDenied);
        if (!input || input.length > 100) return screen("Введите промокод длиной до 100 символов.", [form.back ? button("Назад",form.back) : backToOptions]);
        {
          try {
            const order = store.checkout(id, { code: input, replace: form.orderId });
            clear();
            return checkoutScreen(order);
          } catch (error) {
            if (!Object.hasOwn(errors, error.code)) throw error;
            const retry = ["invalid_promo", "promo_exhausted"].includes(error.code);
            return screen(errors[error.code] + (retry ? "\nМожно отправить другой код." : ""), [form.back ? button("Назад",form.back) : backToOptions, help]);
          }
        }
      case "checkout": {
        requireThat(mayBuy, purchaseDenied);
        const active = store.pendingOrder(id);
        clear();
        return checkoutScreen(store.checkout(id, { snapshot: store.offer(id).snapshot, replace: active?.promo_id ? active.id : undefined }));
      }
      case "cancel":
        clear();
        return screen("Действие отменено.", [menu, help]);
      case "my-order": {
        store.expire();
        const order = store.one("SELECT * FROM orders WHERE buyer_id=? AND buyer_role='parent' ORDER BY created_at DESC,rowid DESC LIMIT 1", id);
        if (!order) return screen("Заказ не найден.", [button("Настройки", "settings"), menu]);
        if (order.status === 'pending') return checkoutScreen(order);
        const status = {paid:'Оплачен', cancelled:'Отменён', expired:'Срок счёта истёк', refunded:'Возврат подтверждён', granted:'Доступ открыт'}[order.status] ?? 'Уточняется';
        return screen((simulatedPayment ? "Тестовая оплата: деньги не списывались.\n\n" : "") + "Мой заказ\n\n«" + courseTitle + "»\nСумма: " + money(order.amount) + "\nСтатус: " + status + ".",
          [button("Настройки", "settings"), menu]);
      }
      case "receipts": {
        const receipts = store.all("SELECT kind,created_at FROM learning_receipts WHERE account_id=? ORDER BY created_at DESC", id);
        return screen(receipts.length ? "Подтверждения\n\n" + receipts.map(r => r.kind === "payment" ? (simulatedPayment ? "Тестовая оплата подтверждена, списания не было." : "Оплата была подтверждена.") : "Семейная привязка была подтверждена. Актуальный доступ — в разделе курса.").join("\n") : "Подтверждений пока нет.", [button("Назад", "settings-course")], [menu]);
      }
      case "id":
        return screen("ID вашего аккаунта: " + id, [menu]);
      case "course-tips": {
        const member=access(id);
        return screen("✨ Как получить максимум\n\nСмотрите уроки по порядку, пробуйте упражнения на тренировках и возвращайтесь к материалам. Добавьте время тренировок, чтобы бот мог напомнить об упражнении перед тренировкой или спросить, как оно получилось, после неё. Его можно настроить сейчас или позже; напоминания можно изменить или выключить в настройках.",
          member && ['athlete','shared'].includes(member.role) && [button('📅 Настроить расписание','training')], [button('Позже',member?'course':'start')], [button('⚙️ Настройки','settings')]);
      }
      case "help":
        return screen("Начать можно с бесплатного урока. В «Правилах курса» описаны задания и доступ к блокам.", [rules, menu]);
    }
    const [operation, orderId, role] = action.split(":");
    if (!["order-view", "buy-role", "pay", "pay-adult", "pay-parent", "pay-athlete", "provider-parent", "provider-athlete", "activate-parent", "activate-athlete", "void"].includes(operation) || !uuid.test(orderId ?? "")) return;
    if (operation === "order-view") {
      if (form?.kind === "promo" && form.orderId === orderId) clear();
      const active = store.pendingOrder(id);
      return active?.id === orderId ? checkoutScreen(active) : screen(errors.order_inactive, [backToOffer]);
    }
    if (operation === "buy-role") {
      requireThat(mayBuy, purchaseDenied);
      const active = store.pendingOrder(id);
      if (active?.id !== orderId) return screen(errors.order_inactive, [backToOffer], [menu]);
      return role ? checkoutScreen(store.selectBuyerRole(id, orderId, role)) : checkoutScreen(active, true);
    }
    if (operation === "void") {
      requireThat(mayBuy, "Этот счёт доступен только покупателю.");
      store.checkout(id, { cancel: orderId });
      clear();
      return offerScreen(id, account);
    }
    requireThat(mayBuy || enrollment?.buyer_id === id, "Этот счёт доступен только покупателю.");
    if (operation.startsWith("activate-")) {
      const expectedRole = operation.slice(9);
      if (enrollment?.order_id === orderId && enrollment.buyer_id === id && enrollment.buyer_role === expectedRole) return purchaseCompleteScreen(store,enrollment,remindersEnabled);
      const active=store.pendingOrder(id);
      requireThat(active?.id===orderId && active.amount===0 && active.category==='promotion' && active.buyer_role===expectedRole,"Бесплатная активация недоступна. Откройте актуальный заказ.");
      let member;
      try { member=onFreePurchase(id,orderId,expectedRole); }
      catch (error) { requireThat(false,error.message); }
      clear(); return purchaseCompleteScreen(store,member,remindersEnabled);
    }
    if (externalPayments && operation.startsWith("provider-")) {
      const active = store.pendingOrder(id);
      const expectedRole = operation.slice(9);
      if (enrollment?.order_id === orderId && enrollment.buyer_id === id && enrollment.buyer_role === expectedRole &&
          store.one("SELECT 1 FROM orders WHERE id=? AND status='paid'", orderId)) {
        return purchaseCompleteScreen(store, enrollment, remindersEnabled);
      }
      if (active?.id !== orderId || active.buyer_role !== expectedRole) return screen(errors.order_inactive, [backToOffer], [menu]);
      if (active.amount===0) return checkoutScreen(active);
      if (needsPaymentContact(orderId)) {
        begin("payment-contact", { orderId, role: expectedRole });
        return screen("Введите email или телефон для чека.", [button("Назад", "order-view:" + orderId)]);
      }
      onPaymentRequest(id, orderId, expectedRole);
      return { paymentRequest: { owner: id, orderId, role: expectedRole } };
    }
    if (externalPayments) return screen("Для оплаты откройте счёт заново.", [backToOffer], [menu]);
    if (operation === "pay" || operation === "pay-adult") {
      if (enrollment) return screen("Покупка завершена.", [menu]);
      const active = store.pendingOrder(id);
      return active?.id === orderId ? checkoutScreen(active, true) : screen(errors.order_inactive, [backToOffer], [menu]);
    }
    const firstPurchase = store.one("SELECT status FROM orders WHERE id=? AND buyer_id=?", orderId, id)?.status !== "paid";
    const member = store.pay(id, orderId, { expectedRole: operation.slice(4) });
    onPurchase(id, member, firstPurchase);
    clear();
    return purchaseCompleteScreen(store, member, remindersEnabled);
  }

  return function flow(id, action, input, context = {}) {
    return store.tx(() => {
      if (store.account(id)?.deleted_at != null) {
        if (action.startsWith("telegram:")) return;
        return screen("Личные данные этого аккаунта удалены. Для связи с организацией воспользуйтесь контактом на сайте.");
      }
      const beta = betaLegal?.route(id, action, input, context);
      if (beta?.resume) {
        ({ action, input } = beta.resume);
      } else if (beta) return beta;
      const isUpdate = Number.isSafeInteger(context.updateId);
      const user = context.user || {};
      const source = action === "start" && /^src_[a-z0-9_-]{1,48}$/i.test(input ?? "") ? input.slice(4) : undefined;
      const personal = betaLegal?.personal(id) !== false;
      if (!action.startsWith("telegram:") && !["owner:previews", "owner:noop"].includes(action) && !action.startsWith("owner:preview:")) {
        store.observe(personal ? { id, name: user.first_name ?
          [user.first_name, user.last_name].filter(Boolean).join(" ") : undefined, username: user.username } : {id}, source);
      }
      if (isUpdate && !store.run("INSERT OR IGNORE INTO learning_updates VALUES (?,?,?)", botId, context.updateId, store.now()).changes) {
        return action === "input" ? undefined : screen("Действие уже обработано. Откройте актуальный экран.", [menu]);
      }
      const current = store.one("SELECT kind,data FROM learning_forms WHERE account_id=? AND expires_at>?", id, store.now());
      const clear = () => store.run("DELETE FROM learning_forms WHERE account_id=?", id);
      const begin = (kind, data = {}) => store.run(`INSERT INTO learning_forms VALUES (?,?,?,?)
        ON CONFLICT(account_id) DO UPDATE SET kind=excluded.kind,data=excluded.data,expires_at=excluded.expires_at`,
      id, kind, JSON.stringify(data), store.now() + 20 * 60_000);
      // Leaving a reply invalidates both the input target and its confirmation.
      if (['support-reply', 'support-confirm', 'support-ask', 'support-more'].includes(current?.kind) &&
          action !== 'input' && !action.startsWith('support-send:') && !action.startsWith('telegram:')) clear();
      const args = { id, action, input, context, betaLegal, account: store.account(id), begin, clear,
        form: current && { kind: current.kind, ...JSON.parse(current.data) } };
      try {
        const address = store.one("SELECT * FROM learning_address WHERE account_id=?", id);
        if (betaLegal?.eligible(id) && (action === "child-start" || !personal)) {
          store.run("INSERT OR IGNORE INTO learning_address VALUES(?,NULL,1)",id);
        }
        if (action === "start" && (!input || source) && !address && (personal || !access(id))) {
          if (!personal) return { ...base(args), text: introduction };
          store.run("INSERT INTO learning_address(account_id,completed) VALUES(?,0)", id);
          begin("onboarding-name");
          return { text: betaLegal?.eligible(id) ? introduction + "\n\n👋 Напиши имя или отправь /skip." : welcome, persistent: true };
        }
        if (action === "account-name") {
          begin("account-name");
          return screen("Как обращаться к вам?", [button("Назад", "settings")], [menu]);
        }
        if (!personal && (action === 'onboarding-skip' || (action === 'input' && address?.completed === 0))) {
          store.run('UPDATE learning_address SET address=NULL,completed=1 WHERE account_id=?',id);
          clear();
          return base({ ...args, action:'start' });
        }
        if (action === "onboarding-skip" || (action === "input" && (["onboarding-name", "account-name"].includes(args.form?.kind) || address?.completed === 0))) {
          requireThat(["onboarding-name", "account-name"].includes(args.form?.kind) || address?.completed === 0, "Этот экран устарел. Откройте настройки заново.");
          let value = address?.address ?? null;
          if (action === "input" && !/^(?:пропустить|\/skip)$/i.test(input)) {
            value = normalizeName(input);
            requireThat(value, "Введите имя до 50 символов: буквы, пробелы, дефис, апостроф или точку.");
          }
          store.run("INSERT INTO learning_address VALUES(?,?,1) ON CONFLICT(account_id) DO UPDATE SET address=excluded.address,completed=1", id, value);
          clear();
          if (args.form?.kind === "account-name") return screen("Обращение сохранено.", [menu]);
          const home = base({ ...args, action: "start" });
          if (value) home.text = "Приятно познакомиться, " + value + "!\n\n" + home.text;
          return home;
        }
        if (args.form?.kind === "onboarding-name" && action !== "input" && action !== "start") {
          store.run("UPDATE learning_address SET completed=1 WHERE account_id=?", id);
          clear();
        }
        if (action === "input" && args.form?.kind === "payment-contact") {
          const value = typeof input === "string" ? input.trim() : "";
          const kind = value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? "email" : /^\+?[0-9]{10,15}$/.test(value) ? "phone" : undefined;
          if (!kind) return screen("Введите корректный email или телефон для чека.", [button("Назад", "order-view:" + args.form.orderId)]);
          const order = store.pendingOrder(id);
          if (!order || order.id !== args.form.orderId || order.buyer_role !== args.form.role) { clear(); return screen("Счёт устарел. Откройте заказ заново.", [menu]); }
          onPaymentRequest(id, order.id, args.form.role, { kind, value });
          clear();
          return { paymentRequest: { owner: id, orderId: order.id, role: args.form.role } };
        }
        let member = access(id);
        if (action === "rules-accept") {
          const pending = store.one("SELECT * FROM learning_rules_pending WHERE account_id=?", id);
          store.run("DELETE FROM learning_rules_pending WHERE account_id=?", id);
          requireThat(pending && member && ["shared", "athlete"].includes(member.role) && member.id === pending.enrollment_id, "Доступ изменился. Откройте курс заново.");
          store.run("INSERT OR IGNORE INTO learning_rules_acceptance VALUES(?,?,?,?)", id, member.id, rulesVersion, store.now());
          args.action = pending.action;
        }
        if (/^(?:video|watch|homework|hw|finish|notes):/.test(args.action) && member && ["shared", "athlete"].includes(member.role) &&
          !betaLegal?.rulesAccepted(id) && !store.one("SELECT 1 FROM learning_rules_acceptance WHERE account_id=? AND enrollment_id=? AND version=?", id, member.id, rulesVersion)) {
          store.run("INSERT INTO learning_rules_pending VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET enrollment_id=excluded.enrollment_id,action=excluded.action", id, member.id, args.action);
          return screen(rulesText, [button("Понятно, продолжить", "rules-accept", "primary")], [menu]);
        }
        for (const handler of handlers) {
          const result = handler(args);
          if (result) return result;
        }
        if (action.startsWith("telegram:")) return;
        return base(args);
      } catch (error) {
        if (!(error instanceof LearningError) && !Object.hasOwn(errors, error.code)) throw error;
        if (["order_inactive", "buyer_role_required", "buyer_role_changed"].includes(error.code)) {
          return screen(errors[error.code], [backToOffer], [menu, help]);
        }
        return screen(errors[error.code] ?? error.message, [menu, help], current && [cancel]);
      }
    });
  };
}
