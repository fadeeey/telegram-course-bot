import { AppError } from "./store.mjs";
import { courseTitle, releaseLessons, releaseWelcome } from "./course-release.mjs";
import { questionnaires } from "./release-media.mjs";

const button = (text, callback_data) => ({ text, callback_data });
const menu = button("К меню", "start");
const familyAccess = button("Семейный доступ", "family");
const decline = button("Пока не покупаю", "feedback:decline");
const choices = {
  demo: [["clear", "Урок был понятен"], ["questions", "Остались вопросы"], ["not_relevant", "Тема нам не подошла"]],
  course: [["useful", "Курс был полезен"], ["more_practice", "Нужно больше практики"], ["unclear", "Не всё было понятно"]],
  decline: [["price", "Не подходит цена"], ["format", "Не подходит формат"], ["time", "Нужно время подумать"], ["other", "Другая причина"]],
};

function screen(text, ...rows) {
  return { text, reply_markup: { inline_keyboard: rows } };
}

export function telegramCourse(store, username, authorUsername, { payments, media = new Map(), price, release = Boolean(payments) } = {}) {
  const contact = authorUsername && { text: "Написать автору", url: "https://t.me/" + authorUsername };
  const myCourse = button(release ? "Мои уроки" : "Мой курс", "course");
  const program = button("Программа курса", "about");
  const free = button("Смотреть бесплатный урок", "demo");
  const buy = button("Купить курс", "buy");
  const help = button("Помощь", "help");
  const checkPayment = button("Проверить оплату", "paykeeper-refresh");
  const money = (amount) => new Intl.NumberFormat("ru-RU").format(amount / 100) + " ₽";
  const outline = releaseLessons.map(({ title, description }, index) => `${index + 1}. ${title}\n${description}`).join("\n\n");
  const offer = () => "Полный курс «" + courseTitle + "» — " + money(price) +
    ". В стоимость входят шесть видеоуроков с конспектами и упражнениями. Доступ бессрочный для родителя и одного ребёнка.";

  function nextFor(account) {
    if (store.activeViewer(account)) return myCourse;
    if (!canDecline(account)) return button("Проверить доступ", "course");
    return store.orderFor(account) ? button("Продолжить покупку", "buy") : buy;
  }

  function about(account) {
    return screen("Программа «" + courseTitle + "»\n\n" + outline +
      "\n\nК каждому уроку есть конспект и короткая практика. Первый урок бесплатный. Полный курс — " + money(price) + ".",
      [free], [nextFor(account)], [menu, help]);
  }

  function canReview(account, progress) {
    if (progress.viewer.slot !== "adult") return false;
    if (progress.completed) return true;
    const { child } = store.family(account);
    return Boolean(child && store.courseFor(child.account_id).completed);
  }

  function pendingChild(code) {
    return screen(payments ? "Твой код для родителя — " + code + ".\nПередай его родителю. После подтверждения нажми «Проверить доступ»."
      : "Код для родителя: " + code + "\nПередайте его родителю. После подтверждения нажмите «Проверить доступ».",
      [{ text: "Скопировать код", copy_text: { text: code } }], [button("Проверить доступ", "course"), menu]);
  }

  function course(account) {
    const viewer = store.activeViewer(account);
    const order = store.orderFor(account);
    if (!viewer) {
      if (order?.status === "refunded") {
        return { ...screen("По этому тестовому заказу проведён возврат. Доступ закрыт.\nНомер заказа " + order.id, [menu]), hidePaid: true };
      }
      const invitation = store.inviteRequestStatus(account);
      if (invitation?.state === "pending") return pendingChild(invitation.code);
      if (invitation) {
        const reason = {
          rejected: "Родитель отклонил заявку. Если это ошибка, попросите его прислать новую ссылку.",
          "access-closed": "Семейный доступ сейчас закрыт. Уточните статус заказа у родителя.",
          "invite-closed": "Приглашение больше не действует. Попросите родителя прислать новую ссылку.",
          "slot-taken": "По этому заказу уже подтверждён другой аккаунт ребёнка. Уточните статус у родителя.",
        }[invitation.state];
        return { ...screen(reason, [button("Проверить доступ", "course"), menu]), hidePaid: true };
      }
      if (release) {
        if (order?.status === "pending") return checkout(account);
        if (order?.status === "paid") return screen("Заказ оплачен, но у этого аккаунта сейчас нет доступа. Номер заказа " + order.id + ".", [help, menu]);
        return about(account);
      }
      return screen("Тестовый курс. Бессрочный доступ для родителя и одного ребёнка. В тесте деньги не списываются.",
        [button(order ? "Продолжить тестовую оплату" : "Купить в тестовом режиме", "buy")], [decline, menu]);
    }

    const progress = store.courseFor(account);
    const { chapters, resume, completed } = progress;
    const finished = chapters.filter((chapter) => chapter.completed).length;
    const rows = chapters.filter((chapter) => chapter.available).map((chapter) => [
      button((chapter.completed ? "✓ " : "") + chapter.title, "lesson:" + chapter.id),
    ]);
    if (resume) rows.unshift([button("Продолжить", "lesson:" + resume.id)]);
    if (viewer.slot === "adult") {
      rows.push([familyAccess, button("Мой заказ", "order")]);
      if (canReview(account, progress)) rows.push([button("Оставить отзыв", "feedback:course")]);
    }
    if (release) {
      for (const { key, title } of questionnaires) {
        if (media.has(key) && (key !== "survey-parent" || viewer.slot === "adult") && (key !== "survey-after" || completed)) {
          rows.push([button(title, "material:" + key)]);
        }
      }
    }
    rows.push(release ? [menu, help] : [menu]);
    const status = completed ? (release
      ? "Все шесть уроков пройдены. Выбери один приём, который пригодится на следующей тренировке. К урокам, конспектам и практикам можно возвращаться."
      : "Курс завершён. К урокам можно вернуться в любое время.") : "Пройдено уроков " + finished + " из " + chapters.length + ".";
    const locked = chapters.filter((chapter) => !chapter.available).map((chapter) => chapter.title);
    return screen(myCourse.text + "\n" + status + (locked.length ? "\nПосле предыдущих уроков откроются «" + locked.join("», «") + "»." : ""), ...rows);
  }

  function checkout(account) {
    if (store.activeViewer(account) || store.inviteRequestStatus(account)) return course(account);
    if (payments) {
      const current = payments.current(account);
      return current.order ? paykeeperStatus(account, current) : screen(
        offer() + "\n\nТестовая оплата. Деньги не списываются.",
        [button("Получить тестовый счёт", "paykeeper-issue")], [program, decline], [menu, help]);
    }
    const order = store.checkout(account);
    if (order.status !== "pending") return course(account);
    if (release) return screen(offer() + "\n\nСейчас это пример покупки. Деньги не списываются и данные карты не нужны.\n\nЗаказ № " + order.id + ".",
      [button("Имитировать оплату", "test-pay")], [decline], [program, help], [menu]);
    return screen("Тестовый заказ " + order.id + "\nСумма в демо " + order.amount / 100 + " ₽. Деньги не списываются.",
      [button("Подтвердить тестовую оплату", "test-pay")], [decline], [myCourse, menu]);
  }

  function paykeeperStatus(account, { order, state, url }) {
    if (!order) return checkout(account);
    if (order.status === "paid" && store.activeViewer(account)?.slot === "adult") {
      return screen("Оплата подтверждена. Курс открыт. Можете начать смотреть уроки или пригласить ребёнка с отдельным аккаунтом Telegram.",
        [button("Открыть курс", "course"), button("Семейный доступ", "family")], [menu]);
    }
    if (order.status !== "pending") return course(account);
    const reference = "Заказ № " + order.id + ".\n";
    const support = [button("Помощь с оплатой", "help"), menu];
    if (url) return screen(reference + "Тестовая оплата на " + money(order.amount) + ". Деньги не списываются. После оплаты вернитесь в бот и проверьте статус.",
      [{ text: "Перейти к тестовой оплате", url }], [checkPayment], support);
    if (state === "expired") return screen(reference + "Срок действия счёта истёк. По нему оплата не прошла. Можно открыть новый счёт.",
      [button("Получить новый счёт", "paykeeper-issue")], support);
    if (!state) return screen(reference + "Получите тестовый счёт, чтобы перейти к оплате.",
      [button("Получить тестовый счёт", "paykeeper-issue")], support);
    return screen(reference + "Уточняем состояние счёта в PayKeeper. Если вы уже завершили оплату, проверьте статус чуть позже.",
      [checkPayment], support);
  }

  function orderScreen(account) {
    const order = store.orderFor(account);
    if (order?.status !== "paid") return course(account);
    return screen("Тестовая оплата подтверждена.\nНомер заказа " + order.id,
      payments ? [checkPayment, button("Помощь с оплатой", "help")] : [button("Помощь с оплатой", "help")], [myCourse, menu]);
  }

  function family(account, note) {
    const { child, requests, hasInvite } = store.family(account);
    const prefix = note ? note + "\n" : "";
    if (child) return screen(prefix + "Аккаунт ребёнка закреплён за этим заказом.", [myCourse, menu]);
    const rows = [];
    if (hasInvite) rows.push([button("Обновить статус", "family"), button("Отозвать ссылку", "revoke")]);
    if (requests.length) rows.push([button("Отклонить заявку по коду", "reject-help")]);
    rows.push([button(hasInvite ? "Создать новую ссылку" : "Пригласить ребёнка", "invite")], [myCourse, menu]);
    const pending = hasInvite ? "\nЗаявок по текущей ссылке: " + requests.length + ". Когда ребёнок пришлёт код, отправьте эти шесть цифр боту." : "";
    return screen(prefix + "Детское место свободно." + pending, ...rows);
  }

  function lesson(account, lessonId, markDone) {
    if (markDone) store.complete(account, lessonId);
    const { course: progress, lesson: current } = markDone ? store.lessonFor(account, lessonId) : store.visit(account, lessonId);
    const next = progress.chapters[progress.chapters.findIndex(({ id }) => id === lessonId) + 1];
    if (release) {
      if (markDone) {
        const rows = [];
        if (next?.available) rows.push([button("Следующий урок", "lesson:" + next.id)]);
        if (progress.completed) {
          if (media.has("survey-after")) rows.push([button("Опросник после курса", "material:survey-after")]);
          if (progress.viewer.slot === "adult") rows.push([button("Оставить отзыв", "feedback:course")]);
        }
        rows.push([myCourse, button("К видео", "lesson:" + lessonId)]);
        return screen(progress.completed
          ? "Все шесть уроков пройдены. Выбери один приём, который пригодится на следующей тренировке. К материалам можно возвращаться."
          : "Урок «" + current.title + "» отмечен пройденным.", ...rows);
      }
      return releaseLesson(current, next, progress, account);
    }
    const rows = [];
    if (!current.completed) rows.push([button("Отметить пройденным", "done:" + lessonId)]);
    if (next?.available) rows.push([button("Следующий урок", "lesson:" + next.id)]);
    rows.push([button("К оглавлению", "course")]);
    if (progress.completed && progress.viewer.slot === "adult") {
      rows.push([button("Оставить отзыв", "feedback:course")]);
    }
    return {
      ...screen(current.title + "\n" + current.summary +
        (progress.completed ? "\nКурс завершён." : current.completed ? "\nУрок отмечен пройденным." : ""), ...rows),
      clip: "paid",
    };
  }

  function releaseLesson(current, next, progress, account) {
    const rows = [];
    if (!progress) rows.push([button("Я посмотрел", "demo_done")], [nextFor(account)]);
    rows.push([button("Практика после видео", "practice:" + current.id)]);
    if (media.has("notes-" + current.id)) rows.push([button("Открыть конспект", "notes:" + current.id)]);
    if (progress && !current.completed && media.has(current.id)) rows.push([button("Отметить пройденным", "done:" + current.id)]);
    if (next?.available) rows.push([button("Следующий урок", "lesson:" + next.id)]);
    rows.push(progress ? [myCourse] : [program, menu]);
    const asset = media.get(current.id);
    const title = progress ? current.title : "Бесплатный урок · " + current.title;
    if (!asset) return screen(title + "\n\n" + current.summary + "\n\nВидео сейчас недоступно. Можно открыть практику или вернуться к уроку позже.", ...rows);
    return { ...screen(title + "\n\n" + current.summary +
      (asset.fixture ? "\n\nТестовый ролик для проверки доступа." : "") +
      (current.completed ? "\n\nУрок отмечен пройденным." : ""), ...rows), clip: current.id, restricted: current.id !== "lesson-1" };
  }

  function lessonExtra(account, lessonId, isNotes) {
    const viewer = store.activeViewer(account);
    const freeLesson = lessonId === "lesson-1";
    const current = viewer ? store.lessonFor(account, lessonId).lesson : freeLesson ? releaseLessons[0] : store.lessonFor(account, lessonId).lesson;
    const rows = viewer
      ? [[button("К видео", "lesson:" + lessonId), myCourse]]
      : [[button("К видео", "demo"), nextFor(account)], [program, menu]];
    if (isNotes) {
      const clip = "notes-" + lessonId;
      if (!media.has(clip)) return screen("Конспект пока готовится к загрузке.", ...rows);
      return { ...screen("Конспект · " + current.title, ...rows), clip, restricted: !freeLesson };
    }
    if (viewer && !current.completed && media.has(lessonId)) rows.unshift([button("Отметить пройденным", "done:" + lessonId)]);
    return screen(current.title + "\n\n" + current.practice, ...rows);
  }

  function feedback(account, stage, choice) {
    const viewer = store.activeViewer(account);
    if (viewer?.slot === "child" || (stage === "course" && (!viewer || !canReview(account, store.courseFor(account)))) ||
        (stage === "decline" && !canDecline(account))) {
      return course(account);
    }
    if (choice) {
      if (!choices[stage].some(([value]) => value === choice)) return;
      store.saveFeedback(account, stage, choice);
      if (stage === "decline" && choice === "other") {
        return screen("Если хотите пояснить причину, отправьте /feedback и свой комментарий, до 400 символов и без личных данных ребёнка. Можно пропустить.",
          [button("Пропустить", "about"), menu]);
      }
      return screen("Спасибо за отзыв!", [release && !viewer ? program : myCourse, menu]);
    }
    const prompt = {
      demo: release ? "Что вы думаете о бесплатном уроке?" : "Поделитесь впечатлением о демоуроке.", course: "Что вы думаете о курсе?",
      decline: "Если хотите, расскажите, почему пока решили отложить покупку.",
    }[stage];
    const back = { demo: "demo_done", course: "course", decline: "about" }[stage];
    return screen(prompt,
      ...choices[stage].map(([value, label]) => [button(label, "feedback:" + stage + ":" + value)]),
      [button("Пропустить", back)]);
  }

  function canDecline(account) {
    const order = store.orderFor(account);
    return (!order || order.status === "pending") && !store.activeViewer(account) && !store.inviteRequestStatus(account);
  }

  return (id, action, input) => {
    const account = "tg:" + id;
    try {
      if (release) {
        const extra = /^(practice|notes):(lesson-[1-6])$/.exec(action);
        if (extra) return lessonExtra(account, extra[2], extra[1] === "notes");
        const survey = questionnaires.find(({ key }) => action === "material:" + key);
        if (survey && media.has(survey.key)) {
          const { viewer, completed } = store.courseFor(account);
          if ((survey.key === "survey-parent" && viewer.slot !== "adult") || (survey.key === "survey-after" && !completed)) return course(account);
          return { ...screen(survey.title + "\nОтветы можно заполнить для себя.", [myCourse, menu]), clip: survey.key, restricted: true };
        }
      }
      const lessonAction = /^(lesson|done):(lesson-[\w-]+)$/.exec(action);
      if (lessonAction) {
        if (release && lessonAction[2] === "lesson-1" && !store.activeViewer(account)) return releaseLesson(releaseLessons[0], undefined, undefined, account);
        if (release && lessonAction[1] === "done" && !media.has(lessonAction[2])) return lesson(account, lessonAction[2], false);
        return lesson(account, lessonAction[2], lessonAction[1] === "done");
      }
      const feedbackAction = /^feedback:(demo|course|decline)(?::([a-z_]+))?$/.exec(action);
      if (feedbackAction) return feedback(account, feedbackAction[1], feedbackAction[2]);
      switch (action) {
        case "course": return course(account);
        case "buy": return checkout(account);
        case "order": return orderScreen(account);
        case "start":
          if (release) {
            if (store.activeViewer(account)) return screen("Курс «" + courseTitle + "» открыт. Выберите урок или продолжите с того места, где остановились.",
              [myCourse], [program, help]);
            if (!canDecline(account)) return screen(releaseWelcome, [nextFor(account)], [free], [program, help]);
            return screen(releaseWelcome, [free], [program, help], [nextFor(account)]);
          }
          return;
        case "demo":
          if (release) return store.activeViewer(account) ? lesson(account, "lesson-1", false) : releaseLesson(releaseLessons[0], undefined, undefined, account);
          return;
        case "paykeeper-issue":
          if (!payments) return;
          if (store.activeViewer(account) || store.inviteRequestStatus(account)) return course(account);
          return payments.issue(account).then((status) => paykeeperStatus(account, status));
        case "paykeeper-refresh":
          if (!payments) return;
          return payments.refresh(account).then((status) => paykeeperStatus(account, status));
        case "test-pay": {
          if (payments) return course(account);
          const order = store.orderFor(account);
          if (!order || order.status !== "pending") return course(account);
          const attempt = store.paymentAttempt(account, order.id);
          store.applyPayment({ paymentId: "demo-" + attempt.id, attemptId: attempt.id, amount: order.amount, currency: order.currency });
          if (release) return screen("Тестовая покупка завершена. Все шесть уроков открыты. Ребёнок может смотреть с вашего устройства или со своего аккаунта по приглашению.",
            [myCourse], [button("Пригласить ребёнка", "invite")], [menu, help]);
          return course(account);
        }
        case "family": return family(account);
        case "invite": {
          const token = store.createInvite(account);
          const url = "https://t.me/" + username + "?start=child_" + token;
          return screen("Отправьте ссылку ребёнку. Она действует один час. Попросите код с нужного аккаунта, затем отправьте эти шесть цифр боту. После подтверждения аккаунт закрепится за заказом.",
            [{ text: "Скопировать ссылку", copy_text: { text: url } }], [familyAccess, menu]);
        }
        case "child-start": {
          return pendingChild(store.requestInvite(account, input));
        }
        case "confirm-child": {
          store.confirmInviteByCode(account, input);
          return family(account, "Семейный доступ подтверждён. Ребёнок может открыть «" + myCourse.text + "» в своём чате.");
        }
        case "reject-help":
          if (!store.family(account).requests.length) return family(account);
          return screen("Чтобы отклонить только одну заявку, отправьте слово «Отклонить» и её шестизначный код, который вам прислал владелец аккаунта. Остальные заявки сохранятся.", [familyAccess]);
        case "reject-child":
          store.rejectInviteByCode(account, input);
          return family(account, "Заявка отклонена. Остальные заявки по ссылке сохранены.");
        case "decline-message":
          if (!canDecline(account)) return course(account);
          if (typeof input !== "string" || !input || input.length > 400) {
            return screen("Отправьте /feedback и комментарий длиной до 400 символов.", [button("Пропустить", "about"), menu]);
          }
          store.savePurchaseComment(account, input);
          return screen("Спасибо за отзыв!", [release ? program : myCourse, menu]);
        case "revoke":
          store.revokeInvite(account);
          return family(account, "Ссылка отозвана.");
        case "demo_done":
          if (release) return screen("После первого урока попробуйте выбрать одну задачу на ближайшую тренировку. Например, перед заездом вспомнить один ориентир от тренера.\n\nВ следующем уроке спортсмен разберётся, как заметить волнение перед стартом и выбрать ближайшее действие.",
            [nextFor(account)], [button("Попробовать упражнение", "practice:lesson-1")], [program, help],
            [button("Пересмотреть урок", "demo"), menu],
            ...(store.activeViewer(account)?.slot === "child" ? [] : [[button("Оставить отзыв об уроке", "feedback:demo")]]));
          return screen("Демоурок завершён. Можно узнать о курсе, поделиться впечатлением или задать вопрос.",
            [button("О курсе", "about"), myCourse], [button("Оставить отзыв", "feedback:demo"), button("Задать вопрос", "help")], [menu]);
        case "about":
          if (release) return about(account);
          return screen("«Смелее к старту» — курс спортивной психологии для юных горнолыжников и их родителей. В тестовом курсе три главы.",
            [myCourse, menu], ...(canDecline(account) ? [[decline]] : []));
        case "help":
          if (release) return screen("Помощь\n\nГде посмотреть уроки? Первый урок открыт сразу. После покупки откройте «Мои уроки», чтобы посмотреть все материалы.\n\nМожно смотреть с аккаунта ребёнка? Да. После покупки родитель может открыть «Семейный доступ» и отправить приглашение на один аккаунт ребёнка." +
            (payments ? "\n\nКак проверить оплату? Откройте «Продолжить покупку» или отправьте /course." : "\n\nКак попробовать покупку? Кнопка «Купить курс» откроет тестовый заказ без списания денег."),
            ...(contact ? [[contact]] : []), [nextFor(account)], [free], [menu]);
          return contact
            ? screen("По вопросам о курсе и доступе можно написать автору.", [contact], [myCourse, menu])
            : screen("Контакт автора появится после настройки. По вопросу об оплате пригодится номер заказа из «Мой курс».", [myCourse, menu]);
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (["confirm-child", "reject-child", "invite"].includes(action) && store.activeViewer(account)?.slot === "adult") {
        return family(account, error.message);
      }
      return { ...screen(error.message, [release ? nextFor(account) : myCourse, menu]), hidePaid: error.status === 403 && !store.activeViewer(account) };
    }
  };
}
