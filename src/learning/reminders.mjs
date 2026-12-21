import { blockAnnouncement } from "./notice-copy.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createParentNotifications } from "./parent-notifications.mjs";
import { addDays, day, instant, local, minute, parseTime, showTime } from "./time.mjs";
import { buy, buttonLabel, button, course, help, menu, migrate, requireThat, screen } from "./ui.mjs";

const prefsButton = button("🔔 Уведомления", "preferences");
const habitButton = button("🌱 Мои привычки", "habits");
const profileButton = button("👤 Профиль", "profile");
const trainingButton = button("📅 Тренировки", "training");
const kinds = { training: "Тренировки", homework: "Домашние задания", habit: "Привычки", checkin: "Вопросы после тренировки" };
const softKinds = Object.keys(kinds);
const uuid = /^[a-f0-9-]{36}$/;

export function createReminders(store, { family, profiles, blocks, outbox, username, enabled = false, marketingEnabled = enabled }) {
  migrate(store, "reminders-1", `
    CREATE TABLE notification_preferences (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0, muted_until INTEGER, quiet_start INTEGER NOT NULL,
      quiet_end INTEGER NOT NULL, disabled TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    CREATE TABLE habits (
      id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
      block_id TEXT NOT NULL, cadence TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(enrollment_id,block_id)
    ) STRICT;
    CREATE TABLE habit_checks (
      habit_id TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE, occurrence TEXT NOT NULL,
      state TEXT NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY(habit_id,occurrence)
    ) STRICT;
  `);
  migrate(store, "habits-explicit-restart-1", `UPDATE habits SET state='legacy' WHERE state='active';`);
  migrate(store, "habits-preserve-active-1", `UPDATE habits SET state='active' WHERE state='legacy';`);
  const { config } = store;
  const catalogFor = (enrollment) => Object.fromEntries(store.curriculum(enrollment).lessons.map((lesson) => [lesson.id, lesson]));
  const currentHabits = Object.fromEntries(config.lessons.filter(lesson => lesson.habit).map(lesson => [lesson.id, lesson]));
  const editable = (id) => {
    const access = family.access(id);
    requireThat(["athlete", "shared"].includes(access?.role), "Эти настройки доступны на аккаунте участника.");
    return access;
  };
  function preferences(id) {
    return store.one("SELECT * FROM notification_preferences WHERE account_id=?", id) ??
      { account_id: id, enabled: 1, muted_until: null, quiet_start: config.quietStart, quiet_end: config.quietEnd, disabled: "[]" };
  }
  function setPreferences(id, changes) {
    editable(id);
    const p = { ...preferences(id), ...changes };
    store.run(`INSERT INTO notification_preferences VALUES (?,?,?,?,?,?)
      ON CONFLICT (account_id) DO UPDATE SET enabled=excluded.enabled,muted_until=excluded.muted_until,
        quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,disabled=excluded.disabled`,
    id, p.enabled, p.muted_until, p.quiet_start, p.quiet_end, p.disabled);
    return p;
  }
  function habits(enrollment) {
    return store.all("SELECT * FROM habits WHERE enrollment_id=? ORDER BY created_at", enrollment);
  }
  function putHabit(id, blockId, cadence) {
    const access = editable(id);
    const block = blocks.progress(id, blockId);
    const catalog = catalogFor(access.id);
    requireThat(catalog[blockId]?.habit && currentHabits[blockId]?.habit && block.watched_at != null, "Привычка доступна после просмотра блока.");
    requireThat(["daily", "training"].includes(cadence), "Выберите режим практики.");
    store.run(`INSERT INTO habits VALUES (?,?,?,?,?,?)
      ON CONFLICT(enrollment_id,block_id) DO UPDATE SET cadence=excluded.cadence,state='active'`,
    randomUUID(), access.id, blockId, cadence, "active", store.now());
    return store.one("SELECT * FROM habits WHERE enrollment_id=? AND block_id=?", access.id, blockId);
  }
  function occurrence(habit, zone, now) {
    const date = local(now, zone).date;
    if (habit.cadence === "daily") return date;
    const training = trainingDates(habit.enrollment_id, zone, now).filter(({ start, end }) => now >= start - 2 * 60 * minute && now <= Math.max(end ?? start, start) + 3 * 60 * minute)
      .sort((a, b) => Math.abs(now - a.start) - Math.abs(now - b.start))[0];
    return training ? training.key : date + ":manual";
  }
  function mark(id, habitId, state) {
    const { id: enrollment } = editable(id);
    const habit = habits(enrollment).find((row) => row.id === habitId);
    requireThat(habit?.state === "active" && ["done", "skip"].includes(state), "Эта привычка сейчас не отслеживается.");
    const key = occurrence(habit, profiles.profile(enrollment).zone, store.now());
    store.run(`INSERT INTO habit_checks VALUES (?,?,?,?)
      ON CONFLICT (habit_id,occurrence) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at WHERE state<>excluded.state`,
    habit.id, key, state, store.now());
    store.event("habit_check", id, { block_id: habit.block_id, state }, "habit:" + habit.id + ":" + key + ":" + state);
  }
  function trainingDates(enrollment, zone, now) {
    const here = local(now, zone);
    const result = [];
    for (const offset of [-1, 0, 1]) {
      const date = addDays(here.date, offset);
      const weekday = (here.weekday - 1 + offset + 7) % 7 + 1;
      for (const slot of profiles.slots(enrollment)) {
        if (slot.weekday !== weekday) continue;
        result.push({ start: instant(date, slot.start_min, zone), end: slot.end_min == null ? null : instant(date, slot.end_min, zone),
          key: date + ":" + slot.id });
      }
    }
    return result;
  }
  function quietUntil(now, zone, p) {
    const here = local(now, zone);
    const start = p.quiet_start, end = p.quiet_end;
    if (start === end) return now;
    if (start < end && here.clock >= start && here.clock < end) return instant(here.date, end, zone);
    if (start > end && here.clock >= start) return instant(addDays(here.date, 1), end, zone);
    if (start > end && here.clock < end) return instant(here.date, end, zone);
    return now;
  }
  const parentNotices = createParentNotifications(store, {family, profiles, outbox, quietUntil, username});
  function homeworkHandled(enrollment, block, except = "") {
    return Boolean(store.one(`SELECT 1 FROM outbox WHERE kind='homework' AND status IN ('sent','uncertain','leased')
      AND key<>? AND json_extract(data,'$.enrollment_id')=? AND json_extract(data,'$.block')=? LIMIT 1`, except, enrollment, block));
  }
  const trainingPractice = lesson => ["training", "observation", "repetition"].includes(lesson?.practiceType);
  const afterWindow = 15 * minute;
  function plansFor(id, access) {
    const now = store.now();
    const info = profiles.profile(access.id);
    const zone = info.zone;
    const here = local(now, zone);
    const state = blocks.overview(id);
    const catalog = catalogFor(access.id);
    const step = state.steps.find(({ id: key }) => key === state.current);
    const current = step?.watched_at != null && !["locked", "completed"].includes(step.state) && step.homework_status !== "done" ? catalog[step.id] : undefined;
    const trainingSlots = trainingDates(access.id, zone, now);
    const soft = (kind, identity, when, expires, data) => {
      if (when > now + 2 * day || expires <= now) return;
      outbox.enqueue({ key: kind + ":" + access.id + ":" + id + ":" + info.version + ":" + identity, recipient: id,
        kind, dueAt: when, expiresAt: expires, data: { enrollment_id: access.id, profile_version: info.version, ...data } });
    };
    if (trainingPractice(current)) {
      for (const slot of trainingSlots) {
        // A newly watched lesson or a schedule edited after the session must not backfill a question.
        if (step.watched_at > slot.start || info.updated_at > slot.start) continue;
        const suffix = ":" + slot.key;
        if (store.one(`SELECT 1 FROM outbox WHERE kind='training' AND status IN ('sent','uncertain','leased')
          AND json_extract(data,'$.enrollment_id')=? AND json_extract(data,'$.block')=? AND substr(key,-length(?))=? LIMIT 1`, access.id, current.id, suffix, suffix)) continue;
        if (slot.end == null) soft("training", "v3:" + current.id + ":before:" + slot.key, slot.start - config.trainingBeforeMinutes * minute, slot.start, { block: current.id, phase: "before", cadence: "training-v3", occurrence: slot.key });
        else {
          const after = slot.end + config.trainingAfterMinutes * minute;
          soft("training", "v3:" + current.id + ":after:" + slot.key, after, after + afterWindow, { block: current.id, phase: "after", cadence: "training-v3", occurrence: slot.key });
        }
      }
    }
    const due = instant(here.date, config.reminderHour, zone);
    const expires = instant(addDays(here.date, 1), 0, zone);
    if (current && now - step.watched_at >= 3 * day && !homeworkHandled(access.id, current.id)) {
      const at = due >= now ? due : instant(addDays(here.date, 1), config.reminderHour, zone);
      outbox.enqueue({ key: `homework-once:${access.id}:${current.id}`, recipient: id, kind: "homework", dueAt: at,
        data: { enrollment_id: access.id, block: current.id, cadence: "homework-v2", scheduled_date: local(at, zone).date } });
    }
    for (const habit of habits(access.id)) {
      if (habit.state !== "active" || !catalog[habit.block_id]?.habit || !currentHabits[habit.block_id]) continue;
      if (habit.cadence === "daily") {
        if (habit.created_at > due) continue;
        soft("habit", "v3:" + habit.id + ":" + here.date, due, expires,
          { habit: habit.id, occurrence: here.date, frequency: habit.cadence, cadence: "habit-v3" });
      } else if (habit.cadence === "training") {
        for (const slot of trainingSlots) {
          if (local(slot.start, zone).date !== here.date || habit.created_at > slot.start) continue;
          soft("habit", "v3:" + habit.id + ":" + slot.key, slot.start - config.trainingBeforeMinutes * minute,
            Math.max(slot.end ?? slot.start, slot.start) + 3 * 60 * minute,
            { habit: habit.id, occurrence: slot.key, frequency: habit.cadence, cadence: "habit-v3" });
        }
      }
    }
  }
  function marketingAnchor(id) {
    return store.one("SELECT max(created_at) at FROM events WHERE account_id=? AND type IN ('registration','program_opened','free_video_opened','free_video_confirmed','offer_opened','checkout','marketing_optin')", id)?.at;
  }
  function plan() {
    if (!enabled) return;
    parentNotices.plan();
    for (const { account_id: id } of store.all("SELECT a.id AS account_id FROM accounts a LEFT JOIN notification_preferences p ON p.account_id=a.id WHERE COALESCE(p.enabled,1)=1 AND COALESCE(p.muted_until,0)<=?", store.now())) {
      const access = family.access(id);
      if (["athlete", "shared"].includes(access?.role) && !outbox.blocked(id) && !outbox.suppressed(id)) plansFor(id, access);
    }
    if (!marketingEnabled) return;
    for (const { id, first_seen: first } of store.all("SELECT id,first_seen FROM accounts WHERE audience='adult' AND marketing=1")) {
      if (family.access(id) || outbox.blocked(id) || outbox.suppressed(id)) continue;
      const start = marketingAnchor(id) ?? first;
      config.marketingDays.forEach((offset, index) => {
        outbox.enqueue({ key: "marketing:" + id + ":" + index, recipient: id, kind: "marketing",
          dueAt: start + offset * day, expiresAt: start + (offset + 2) * day, data: { dayOffset: offset, index } });
      });
    }
  }
  const link = (label, action) => username ? { inline_keyboard: [[{ text: buttonLabel(label), url: "https://t.me/" + username + "?start=go_" + action }]] } : undefined;
  function preparation(job) {
    const { kind, data, recipient } = job;
    const now = store.now();
    if (["parent-report", "parent-progress"].includes(kind)) return enabled ? parentNotices.preparation(job) : undefined;
    if (kind === "block-open") {
      const enrollment = family.activeEnrollment(data.enrollment_id);
      if (!enrollment) return;
      const target = enrollment.athlete_id ?? enrollment.buyer_id;
      if (outbox.suppressed(target)) return;
      const view = blocks.overview(target);
      if (!view || view.enrollment_id !== enrollment.id || view.current !== data.block_id || view.status !== "active") return;
      return { recipient: target, text: blockAnnouncement(catalogFor(enrollment.id)[data.block_id]), reply_markup: link("▶️ Открыть блок", "block_" + (/^[A-Za-z0-9_-]{1,55}$/.test(data.block_id) && !/^h_[a-f0-9]{32}$/.test(data.block_id) ? data.block_id : "h_" + createHash("sha256").update(data.block_id).digest("hex").slice(0, 32))) };
    }
    if (kind === "training-setup") {
      if (outbox.suppressed(recipient)) return;
      const access = family.access(recipient);
      if (!["athlete", "shared"].includes(access?.role) || access.id !== data.enrollment_id || profiles.slots(access.id).length) return;
      const explicit = store.one("SELECT * FROM notification_preferences WHERE account_id=?", recipient);
      if (explicit && (!explicit.enabled || explicit.muted_until > now || JSON.parse(explicit.disabled).includes("training"))) return;
      const info = profiles.profile(access.id);
      return { dueAt: quietUntil(now, info.zone, explicit ?? preferences(recipient)), text: "Если хотите, добавьте расписание тренировок в настройках курса.", reply_markup: link("Настроить тренировки", "training") };
    }
    // Release 57 queued standalone calendar questions, unrelated to actual sessions.
    if (kind === "checkin" || !enabled || outbox.suppressed(recipient)) return;
    const access = family.access(recipient);
    if (kind === "marketing") {
      if (!marketingEnabled) return;
      const user = store.account(recipient);
      if (!user?.marketing || user.audience !== "adult" || access) return;
      const dueAt = Math.max((marketingAnchor(recipient) ?? user.first_seen) + data.dayOffset * day,
        quietUntil(now, config.zone, preferences(recipient)));
      return { dueAt, text: data.index === 0 ? "Если хотите вернуться к курсу, бесплатный урок и программа ждут в боте. Вопросы можно задать в разделе помощи."
        : "Если курс пока не подошёл, можно поделиться причиной или задать вопрос нам. Напоминания отключаются в «Настройках».",
      reply_markup: link("Открыть настройки", "settings") };
    }
    if (!["training", "homework", "habit"].includes(kind) || !["athlete", "shared"].includes(access?.role) || access.id !== data.enrollment_id) return;
    const p = preferences(recipient);
    const info = profiles.profile(access.id);
    if (!p.enabled || (kind !== "homework" && info.version !== data.profile_version) || JSON.parse(p.disabled).includes(kind)) return;
    let habit;
    if (kind === "habit") {
      habit = habits(access.id).find(row => row.id === data.habit && row.state === "active");
      if (data.cadence !== "habit-v3" || !habit || data.frequency !== habit.cadence || !catalogFor(access.id)[habit.block_id]?.habit || !currentHabits[habit.block_id] ||
          store.one("SELECT 1 FROM habit_checks WHERE habit_id=? AND occurrence=?", habit.id, data.occurrence)) return;
      if (local(now, info.zone).date !== data.occurrence.slice(0, 10)) return;
    }
    if (kind === "homework" && (data.cadence !== "homework-v2" || homeworkHandled(access.id, data.block, job.key))) return;
    if (kind === "training" && data.cadence !== "training-v3") return;
    if (p.muted_until > now) return;
    const here = local(now, info.zone);
    const last = instant(here.date, 0, info.zone);
    const week = instant(addDays(here.date, -6), 0, info.zone);
    const limits = store.one("SELECT count(*) weekly, sum(sent_at>=?) today FROM outbox WHERE recipient=? AND priority>=3 AND status='sent' AND sent_at>=?",
      last, recipient, week);
    const state = blocks.overview(recipient);
    if (data.block && (state.current !== data.block || state.status !== "active" || state.steps.find((step) => step.id === data.block).homework_status === "done")) return;
    if (kind === "training") {
      const slot = trainingDates(access.id, info.zone, now).find(s => s.key === data.occurrence);
      const step = state.steps.find(s => s.id === data.block);
      if (!slot || step?.watched_at == null || step.watched_at > slot.start || info.updated_at > slot.start ||
          !trainingPractice(catalogFor(access.id)[data.block])) return;
      const after = slot.end != null;
      if (data.phase !== (after ? "after" : "before") || (after && JSON.parse(p.disabled).includes("checkin"))) return;
      const due = after ? slot.end + config.trainingAfterMinutes * minute : slot.start - config.trainingBeforeMinutes * minute;
      if (now < due || now >= (after ? due + afterWindow : slot.start) ||
          quietUntil(due, info.zone, p) !== due || quietUntil(now, info.zone, p) !== now) return;
    }
    if (kind === "habit") {
      const tomorrow = instant(addDays(here.date, 1), 0, info.zone);
      if (store.one(`SELECT 1 FROM outbox WHERE recipient=? AND kind IN ('training','homework')
            AND status IN ('pending','leased','sent','uncertain') AND due_at>=? AND due_at<? LIMIT 1`, recipient, last, tomorrow)) return;
    }
    if (kind === "homework") {
      const step = state.steps.find(item => item.id === data.block);
      if (step?.watched_at == null || now < step.watched_at + 3 * day) return;
      const eligible = step.watched_at + 3 * day;
      const eligibleDate = local(eligible, info.zone).date;
      let firstEvening = instant(eligibleDate, config.reminderHour, info.zone);
      if (firstEvening < eligible) firstEvening = instant(addDays(eligibleDate, 1), config.reminderHour, info.zone);
      const scheduledEvening = instant(data.scheduled_date, config.reminderHour, info.zone);
      if (Math.max(firstEvening, scheduledEvening) > now) return { dueAt: Math.max(firstEvening, scheduledEvening) };
      const nextEvening = instant(addDays(here.date, 1), config.reminderHour, info.zone);
      const practice = catalogFor(access.id)[data.block]?.practiceType;
      const sameDayTraining = ["training", "observation", "repetition"].includes(practice) && trainingDates(access.id, info.zone, now).some(slot =>
        local(slot.start, info.zone).date === here.date || (slot.end != null && local(slot.end, info.zone).date === here.date));
      if (limits.today || limits.weekly >= config.maxWeeklyReminders || sameDayTraining) return { dueAt: nextEvening };
    } else if (limits.today || limits.weekly >= config.maxWeeklyReminders) return;
    const name = info.preferred || info.name;
    const text = kind === "training"
      ? data.phase === "before" ? "На ближайшей тренировке можно попробовать практику из текущего блока. Она доступна на главной." : "Как прошла тренировка? Если успел попробовать практику, можешь отметить это в задании."
      : kind === "habit" ? "Практика: " + currentHabits[habit.block_id].habit + ". Можно отметить её в разделе привычек."
      : "Как продвигается задание? Можно открыть его и выбрать посильный следующий шаг.";
    const target = kind === "habit" ? "habits" : "course";
    return { dueAt: quietUntil(now, info.zone, p), text: (name ? name + ", " + text[0].toLowerCase() + text.slice(1) : text),
      reply_markup: link(kind === "habit" ? "Открыть привычки" : "На главную", target) };
  }
  function settings(id) {
    const access = family.access(id);
    const user = store.account(id);
    const ownsParentOrder = store.one("SELECT id FROM orders WHERE buyer_id=? AND buyer_role='parent' LIMIT 1", id);
    return screen("Настройки", [button("Как обращаться к вам", "account-name"), button("Мои данные", "support-settings-data")], ["athlete", "shared"].includes(access?.role) && [profileButton, trainingButton],
      ["athlete", "shared"].includes(access?.role) && [prefsButton, habitButton],
      access?.role === "parent" && [button("🔔 Уведомления родителю", "parent-notifications")],
      !access && user?.audience === "athlete" && store.purchaseEligibility(id) === "available" && [buy],
      !access && user?.audience === "adult" && (marketingEnabled || user.marketing) && [button(user.marketing ? "Отключить напоминания о курсе" : "Напомнить о курсе", user.marketing ? "marketing:off" : "marketing:ask")],
      ownsParentOrder && [button("Мой заказ", "my-order")],
      access && (access.role === "parent" || access.buyer_id === id) && access.role !== "locked" && [button("👨‍👩‍👧 Семейный доступ", "family")],
      [button("📚 О курсе и документы", "settings-course")], [menu]);
  }
  function prefs(id) {
    editable(id);
    const p = preferences(id);
    const disabled = JSON.parse(p.disabled);
    return screen("Уведомления " + (p.enabled ? "включены" : "выключены") + "\nТихие часы " +
      showTime(p.quiet_start) + "–" + showTime(p.quiet_end) + (p.muted_until > store.now() ? "\nНапоминания на паузе." : ""),
    [button(p.enabled ? "Выключить" : "Включить", "pref:toggle", "primary"), button(p.muted_until > store.now() ? "Снять паузу" : "Пауза на неделю", "pref:mute")],
    [button("Тихие часы", "pref:quiet")],
    ...softKinds.map((kind) => [button((disabled.includes(kind) ? "Включить: " : "Отключить: ") + kinds[kind], "pref:kind:" + kind)]),
    [button("Назад", "settings"), course]);
  }
  function habitList(id) {
    const access = editable(id);
    const list = habits(access.id).filter(h => catalogFor(access.id)[h.block_id]?.habit && currentHabits[h.block_id]);
    const state = blocks.overview(id);
    const catalog = catalogFor(access.id);
    const options = state.steps.filter((step) => step.watched_at != null && catalog[step.id]?.habit && currentHabits[step.id] && !list.some((h) => h.block_id === step.id));
    return screen("Мои привычки\nЗдесь можно сохранить практику из урока и отмечать, когда получилось её попробовать.",
      ...list.map((h) => [button(currentHabits[h.block_id].habit + (h.state === "active" ? "" : " · на паузе"), "habit:item:" + h.id)]),
      ...options.map(({ id, title }) => [button("Добавить из «" + title + "»", "habit:add:" + id)]), [course, help]);
  }
  function habitCard(id, habit) {
    const catalog = catalogFor(editable(id).id);
    const history = store.all("SELECT state,checked_at FROM habit_checks WHERE habit_id=? ORDER BY checked_at DESC LIMIT 7", habit.id);
    const recent = store.one("SELECT count(*) n FROM habit_checks WHERE habit_id=? AND state='done' AND checked_at>=?", habit.id, store.now() - 14 * day).n;
    const zone = profiles.profile(editable(id).id).zone;
    return screen(currentHabits[habit.block_id].habit + "\n" + (habit.cadence === "daily" ? "Ежедневно" : "На тренировках") +
      "\nПопыток за последние 14 дней: " + recent + (history.length ? "\n\nПоследние отметки\n" +
        history.map((row) => local(row.checked_at, zone).date + " · " + (row.state === "done" ? "Попробовал" : "Пропустил")).join("\n") : ""),
    habit.state === "active" && [button("Попробовал", "habit:done:" + habit.id, "success"), button("Пропустить", "habit:skip:" + habit.id)],
    [button(habit.state === "active" ? "На паузу" : "Возобновить", "habit:pause:" + habit.id),
      button("Изменить частоту", "habit:add:" + habit.block_id)],
    habit.state !== "ended" && [button("Завершить отслеживание", "habit:end:" + habit.id, "danger")], [habitButton, course]);
  }
  function handle({ id, action, input, form, begin, clear }) {
    const parentView = parentNotices.handle({id, action, input, form, begin, clear});
    if (parentView) return parentView;
    if (action === "telegram:block" || action === "telegram:unblock") {
      outbox.updateBlocked(id, action === "telegram:block");
      if (action === "telegram:block") store.run("UPDATE accounts SET marketing=0 WHERE id=?", id);
      return;
    }
    if (action === "settings-course") return screen("📚 О курсе и документы",
      [button("Правила курса", "rules-settings"), button("✨ Как получить максимум", "course-tips")],
      [button("📄 Документы курса", "legal-settings"), button("Подтверждения", "receipts")],
      [button("Назад", "settings")], [menu]);
    if (action === "settings") { if (form?.kind === "account-name" || /^(?:profile|train):/.test(form?.kind ?? "") || form?.kind === "pref:quiet") clear(); return settings(id); }
    const [, operation, key, value] = action.split(":");
    if (action === "preferences") { if (form?.kind === "pref:quiet") clear(); return prefs(id); }
    if (action.startsWith("pref:") || (action === "input" && form?.kind === "pref:quiet")) {
      const current = preferences(id);
      if (operation === "toggle") setPreferences(id, { enabled: Number(!current.enabled) });
      if (operation === "mute") setPreferences(id, { muted_until: current.muted_until > store.now() ? null : store.now() + 7 * day });
      if (operation === "kind" && Object.hasOwn(kinds, key)) {
        const set = new Set(JSON.parse(current.disabled));
        if (set.has(key)) set.delete(key); else set.add(key);
        setPreferences(id, { disabled: JSON.stringify([...set]) });
      }
      if (operation === "quiet") {
        editable(id);
        begin("pref:quiet");
        return screen("Введите начало и конец тихих часов. Чтобы разрешить напоминания до 22:00 включительно, введите 22:01–09:00.", [button("Назад", "preferences")]);
      }
      if (action === "input") {
        const [from, to, extra] = (input ?? "").split(/\s*[-–—]\s*/).map(parseTime);
        requireThat(from !== undefined && to !== undefined && extra === undefined && (input ?? "").split(/[-–—]/).length === 2,
          "Укажите интервал в формате 22:01–09:00.");
        setPreferences(id, { quiet_start: from, quiet_end: to });
        clear();
      }
      return prefs(id);
    }
    if (action === "habits") return habitList(id);
    if (action.startsWith("habit:")) {
      const access = editable(id);
      if (operation === "add") {
        const block = blocks.progress(id, key), lesson = catalogFor(access.id)[key];
        requireThat(lesson?.habit && currentHabits[key] && block.watched_at != null, "Привычка доступна после просмотра блока.");
        return screen(currentHabits[key].habit + "\nКак часто напоминать?", [button("Ежедневно", `habit:set:${key}:daily`), button("На тренировках", `habit:set:${key}:training`)], [habitButton]);
      }
      if (operation === "set") return habitCard(id, putHabit(id, key, value));
      const habit = habits(access.id).find(row => row.id === key);
      requireThat(habit && catalogFor(access.id)[habit.block_id]?.habit && currentHabits[habit.block_id], "Привычка недоступна.");
      if (operation === "done" || operation === "skip") mark(id, key, operation);
      else if (operation === "pause") store.run("UPDATE habits SET state=? WHERE id=?", habit.state === "active" ? "paused" : "active", key);
      else if (operation === "end") store.run("UPDATE habits SET state='ended' WHERE id=?", key);
      else requireThat(operation === "item", "Неизвестное действие.");
      return habitCard(id, habits(access.id).find(row => row.id === key));
    }

  }
  return { handle, plan, preparation, preferences, putHabit, mark, setPreferences, quietUntil };
}

// Static examples contain no account data and do not enqueue messages.
export function previewNotifications() {
  return [
    { kind: 'training', text: 'На ближайшей тренировке можно попробовать практику из текущего блока.' },
    { kind: 'homework', text: 'Как продвигается задание? Можно открыть его и выбрать посильный следующий шаг.' },
    { kind: 'habit', text: 'Можно уделить время практике из курса.' },
    { kind: 'block-open', text: 'Новый блок открыт.' },
    { kind: 'parent-block-open', text: 'Для спортсмена открыт новый блок.' },
    { kind: 'parent-block-complete', text: 'Спортсмен завершил блок.' },
    { kind: 'parent-inactive', text: 'Спортсмен не проявлял активности семь дней.' },
    { kind: 'parent-weekly', text: 'Еженедельный отчёт о прохождении курса.' },
    { kind: 'parent-course-complete', text: 'Спортсмен завершил курс.' },
  ];
}
