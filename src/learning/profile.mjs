import { randomUUID } from "node:crypto";
import { button, course, menu, migrate, requireThat, screen } from "./ui.mjs";
import { parseTime, showTime, validZone, zoneLabel } from "./time.mjs";

const cities = [["Москва", "Europe/Moscow"], ["Екатеринбург", "Asia/Yekaterinburg"], ["Новосибирск", "Asia/Novosibirsk"], ["Владивосток", "Asia/Vladivostok"]];
const days = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const segmenter = new Intl.Segmenter("ru");
const profileButton = button("👤 Профиль", "profile");
const training = button("📅 Тренировки", "training:profile");
const uuid = /^[a-f0-9-]{36}$/;
const profanity = /^(?:хуй|ху[ея]м?|пизда|пиздец|ебать|ёбать|бля|блядь|сука|мудак)[.!]?$/iu;

export function normalizeName(input) {
  const value = input?.normalize("NFC").trim().replace(/ +/g, " ");
  return value && value.length <= 180 && [...segmenter.segment(value)].length <= 50 &&
    /^[\p{L}][\p{L}\p{M} .’'-]*$/u.test(value) &&
    !value.split(" ").some((word) => profanity.test(word)) ? value : undefined;
}

export function createProfiles(store, access, personal) {
  migrate(store, "profile-1", `
    CREATE TABLE training_slots (
      id TEXT PRIMARY KEY,
      enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
      weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
      start_min INTEGER NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
      end_min INTEGER CHECK (end_min IS NULL OR (end_min>start_min AND end_min<start_min+1440)),
      UNIQUE (enrollment_id, weekday, start_min)
    ) STRICT;
  `);
  const profile = id => {
    const row = store.one("SELECT * FROM participants WHERE enrollment_id=?", id);
    if (!row || !personal) return row;
    const participant = store.one("SELECT COALESCE(athlete_id,buyer_id) id FROM enrollments WHERE id=?",id);
    return personal(participant.id) ? row : {...row,name:null,preferred:null};
  };
  const slots = (enrollment) => store.all("SELECT * FROM training_slots WHERE enrollment_id=? ORDER BY weekday,start_min", enrollment);
  const editable = (id) => {
    const member = access(id);
    requireThat(member && ["shared", "athlete"].includes(member.role), "Настройки участника доступны на аккаунте, с которого он проходит курс.");
    return member.id;
  };
  function saveField(id, field, value) {
    requireThat(["name", "preferred", "zone"].includes(field), "Параметр не найден.");
    const enrollment = editable(id);
    const normalized = field === "zone" ? validZone(value) : value === null ? null : normalizeName(value);
    requireThat(normalized !== undefined, field === "zone"
      ? "Укажите смещение, например +3, UTC+05:30 или -4, либо часовой пояс Europe/Moscow."
      : "Введите имя до 50 символов, например Саша или Жан-Люк. Допустимы буквы, пробелы, дефис, апостроф и точка.");
    if (field === "zone") store.run("UPDATE participants SET zone=?,version=version+1,updated_at=? WHERE enrollment_id=? AND zone IS NOT ?", normalized, store.now(), enrollment, normalized);
    else store.run("UPDATE participants SET name=?,preferred=?,version=version+1,updated_at=? WHERE enrollment_id=? AND (name IS NOT ? OR preferred IS NOT ?)", normalized, normalized, store.now(), enrollment, normalized, normalized);
    return profile(enrollment);
  }
  function saveSlot(id, value) {
    return store.tx(() => {
      const enrollment = editable(id);
      const { weekday, start, end, slotId } = value;
      requireThat(Number.isInteger(weekday) && weekday >= 1 && weekday <= 7 && Number.isInteger(start) && start >= 0 && start < 1440 &&
        (end === null || (Number.isInteger(end) && end > start && end < start + 1440)), "Проверьте день и время тренировки.");
      const existing = store.one("SELECT * FROM training_slots WHERE enrollment_id=? AND weekday=? AND start_min=?", enrollment, weekday, start);
      if (existing && !slotId && existing.end_min === end) return existing;
      requireThat(!existing || existing.id === slotId, "На это время уже есть тренировка. Измените её или выберите другое начало.");
      const key = slotId || randomUUID();
      if (slotId) {
        requireThat(store.run("UPDATE training_slots SET weekday=?,start_min=?,end_min=? WHERE id=? AND enrollment_id=?",
          weekday, start, end, key, enrollment).changes, "Тренировка уже удалена.");
      } else store.run("INSERT INTO training_slots VALUES (?,?,?,?,?)", key, enrollment, weekday, start, end);
      store.run("UPDATE participants SET version=version+1,updated_at=? WHERE enrollment_id=?", store.now(), enrollment);
      return store.one("SELECT * FROM training_slots WHERE id=?", key);
    });
  }
  function removeSlot(id, slotId) {
    return store.tx(() => {
      const enrollment = editable(id);
      if (store.run("DELETE FROM training_slots WHERE enrollment_id=? AND id=?", enrollment, slotId).changes) {
        store.run("UPDATE participants SET version=version+1,updated_at=? WHERE enrollment_id=?", store.now(), enrollment);
      }
    });
  }
  const cancel = button("Назад", "train:back");
  const describe = (slot) => days[slot.weekday - 1] + " " + showTime(slot.start_min) +
    (slot.end_min === null ? "" : "–" + showTime(slot.end_min) + (slot.end_min >= 1440 ? " (+1 день)" : ""));
  const trainingScreen = (enrollment, requestedPage = 0, back = "settings") => {
    const schedule = slots(enrollment);
    const page = Math.min(Math.max(0, requestedPage), Math.max(0, Math.ceil(schedule.length / 10) - 1));
    const origin = back === "profile" ? "p" : "s";
    return screen("📅 Расписание тренировок\n\nДобавь дни и время своих тренировок, чтобы получать напоминания в подходящий момент.\n\nЕсли указать только начало, бот может напомнить об упражнении за 35 минут до тренировки. Если добавить время окончания, вместо напоминания бот может спросить через час после тренировки, как всё получилось. В тихие часы он пропустит вопрос. По умолчанию напоминания приходят до 22:00 включительно, а с 22:01 до 09:00 действует тишина. Изменить эти часы можно в разделе «Настройки» → «Уведомления» → «Тихие часы».\n\nРасписание можно изменить в любой момент. Напоминания можно отключить в настройках.\n\nЧасовой пояс: " + zoneLabel(profile(enrollment).zone, store.now()),
      [button("Часовой пояс", "profile:zone:training")],
      [button("Добавить тренировку", "train:add:" + page + ":" + origin, "primary")],
      ...schedule.slice(page * 10, page * 10 + 10).map((slot) => [button(describe(slot), "train:item:" + slot.id + ":" + page + ":" + origin)]),
      [page > 0 ? button("Предыдущая", "train:page:" + (page - 1) + ":" + origin) : null,
        schedule.length > (page + 1) * 10 ? button("Следующая", "train:page:" + (page + 1) + ":" + origin) : null].filter(Boolean),
      [button("Назад", back), course]);
  };
  const profileScreen = (enrollment) => {
    const current = profile(enrollment);
    return screen("Профиль участника\n\nИмя спортсмена: " +
      (current.preferred || current.name || "не указано") + "\nЧасовой пояс: " + zoneLabel(current.zone, store.now()),
      [button("Изменить имя спортсмена", "profile:name")],
      [button("Часовой пояс", "profile:zone"), training], [button("Назад", "settings"), course]);
  };
  function handle({ id, action, input, form, begin, clear }) {
    if (!["profile", "training", "training:profile"].includes(action) && !/^(?:profile|train):/.test(action) &&
      !(action === "input" && /^(?:profile|train):/.test(form?.kind ?? ""))) return;
    const enrollment = editable(id);
    if (action === "profile") { clear(); return profileScreen(enrollment); }
    if (action === "training" || action === "training:profile") { clear(); return trainingScreen(enrollment, 0, action === "training:profile" ? "profile" : "settings"); }
    const contextOf = f => ({slotId:f.slotId, page:f.page??0, origin:f.origin === "p" ? "p" : "s"});
    if (action === "train:back") {
      if (form?.kind === "train:day") { const {slotId,page,origin}=contextOf(form); clear(); if(slotId){const slot=slots(enrollment).find(s=>s.id===slotId);if(slot)return screen(describe(slot),[button("Изменить","train:edit:"+slotId+":"+page+":"+origin),button("Удалить","train:remove:"+slotId+":"+page+":"+origin,"danger")],[button("Назад","train:page:"+page+":"+origin)]);}return trainingScreen(enrollment,page,origin==="p"?"profile":"settings"); }
      if (form?.kind === "train:start") {begin("train:day",contextOf(form));const controls=days.map((label,day)=>button(label,"train:day:"+(day+1)));return screen("В какой день тренировка?",controls.slice(0,4),controls.slice(4),[cancel]);}
      if (form?.kind === "train:end") {begin("train:start",{...contextOf(form),weekday:form.weekday});return screen("Во сколько начинается тренировка? Например, 17:30.",[cancel]);}
      if (form?.kind === "train:save") {begin("train:end",{...contextOf(form),weekday:form.weekday,start:form.start});return screen("Во сколько заканчивается тренировка? Например, 19:00. Время окончания можно пропустить.",[button("Без окончания","train:end:skip")],[cancel]);}
      return screen("Этот экран устарел. Откройте актуальное меню.",[menu]);
    }
    if (action === "train:cancel") {
      clear();
      return trainingScreen(enrollment);
    }
    if (action === "profile:cancel") {
      clear();
      return profileScreen(enrollment);
    }
    const zoneScreen = (origin) => screen("Выберите город или введите смещение от UTC. Местное время тренировок не изменится.\nСейчас: " + zoneLabel(profile(enrollment).zone, store.now()),
      ...cities.map(([name, zone], index) => [button(name + " · " + zoneLabel(zone, store.now()).split(" (")[1].slice(0, -1), "profile:zone:city:" + index)]),
      [button("Ввести смещение вручную", "profile:zone:manual")], [button("Позже", origin === "training" ? "training" : "profile")]);
    const zoneConfirm = (zone, origin) => screen("Сохранить часовой пояс " + zoneLabel(zone, store.now()) + "?", [button("Сохранить", "profile:zone:save", "success")], [button("Назад", "profile:zone:" + origin)]);
    if (action === "profile:zone" || action === "profile:zone:training" || action === "profile:zone:profile") {
      const origin = action.endsWith(":training") ? "training" : "profile";
      begin("profile:zone:choose", { origin });
      return zoneScreen(origin);
    }
    if (/^profile:zone:city:[0-3]$/.test(action) && form?.kind === "profile:zone:choose") {
      const zone = cities[Number(action.at(-1))][1], origin = form.origin;
      begin("profile:zone:confirm", { zone, origin });
      return zoneConfirm(zone, origin);
    }
    if (action === "profile:zone:manual" && form?.kind === "profile:zone:choose") {
      begin("profile:zone:manual", { origin: form.origin });
      return screen("Введите смещение, например +3, UTC+05:30 или -4. Оно фиксировано и не меняется при переходе на летнее время. Можно также ввести часовой пояс, например Europe/Moscow.", [button("Назад", "profile:zone:" + form.origin)]);
    }
    if (action === "input" && form?.kind === "profile:zone:manual") {
      const zone = validZone(input?.trim());
      requireThat(zone !== undefined, "Укажите смещение, например +3, UTC+05:30 или -4, либо часовой пояс Europe/Moscow.");
      const origin = form.origin;
      begin("profile:zone:confirm", { zone, origin });
      return zoneConfirm(zone, origin);
    }
    if (action === "profile:zone:save" && form?.kind === "profile:zone:confirm") {
      saveField(id, "zone", form.zone);
      const origin = form.origin; clear();
      return origin === "training" ? trainingScreen(enrollment) : profileScreen(enrollment);
    }
    if (/^profile:(name|preferred|zone)$/.test(action)) {
      const field = action.split(":")[1];
      begin(action);
      return screen(field === "zone" ? "Введите часовой пояс, например Europe/Moscow. В расписании сохранятся местные часы тренировок."
        : "Как зовут спортсмена? Это имя используется в напоминаниях.",
      field !== "zone" && [button("Оставить поле пустым", "profile:clear")], [button("Назад", "profile:cancel")]);
    }
    if (action === "profile:clear" && /^profile:(name|preferred)$/.test(form?.kind ?? "")) {
      saveField(id, form.kind.split(":")[1], null);
      clear();
      return profileScreen(enrollment);
    }
    if (action === "input" && form.kind.startsWith("profile:")) {
      saveField(id, form.kind.split(":")[1], input);
      clear();
      return profileScreen(enrollment);
    }
    if (action === "train:add" || action.startsWith("train:add:") || action.startsWith("train:edit:")) {
      const parts=action.split(":"), editing=parts[1]==="edit", slotId=editing ? parts[2] : null;
      const pagePart=editing?parts[3]:parts[2], originPart=editing?parts[4]:parts[3];
      const page=/^\d{1,6}$/.test(pagePart??"")?Number(pagePart):0, origin=originPart==="p"?"p":"s";
      if (slotId) requireThat(slots(enrollment).some((slot) => slot.id === slotId), "Тренировка уже удалена.");
      begin("train:day", { slotId, page, origin });
      const controls = days.map((label, day) => button(label, "train:day:" + (day + 1)));
      return screen("В какой день тренировка?", controls.slice(0, 4), controls.slice(4), [cancel]);
    }
    if (/^train:day:[1-7]$/.test(action) && form?.kind === "train:day") {
      begin("train:start", { ...contextOf(form), weekday: Number(action.at(-1)) });
      return screen("Во сколько начинается тренировка? Например, 17:30.", [cancel]);
    }
    if (action === "input" && form.kind === "train:start") {
      const start = parseTime(input);
      requireThat(start !== undefined, "Введите время начала, например 17:30.");
      begin("train:end", { ...contextOf(form), weekday: form.weekday, start });
      return screen("Во сколько заканчивается тренировка? Например, 19:00. Время окончания можно пропустить.",
        [button("Без окончания", "train:end:skip")], [cancel]);
    }
    if (form?.kind === "train:end" && ["input", "train:end:skip"].includes(action)) {
      let end = action === "train:end:skip" ? null : parseTime(input);
      requireThat(end !== undefined && end !== form.start, "Укажите время конца, отличное от начала.");
      if (end !== null && end < form.start) end += 1440;
      const value = { ...contextOf(form), weekday: form.weekday, start: form.start, end };
      begin("train:save", value);
      return screen("Сохранить тренировку?\n" + describe({ weekday: value.weekday, start_min: value.start, end_min: value.end }),
        [button("Сохранить", "train:save", "success")], [cancel]);
    }
    if (action === "train:save" && form?.kind === "train:save") {
      saveSlot(id, form);
      const {page,origin}=contextOf(form);clear();
      return trainingScreen(enrollment,page,origin==="p"?"profile":"settings");
    }
    const [, operation, key, pageKey, originKey] = action.split(":");
    if (operation === "page" && /^\d+$/.test(key)) return trainingScreen(enrollment, Number(key), pageKey === "p" ? "profile" : "settings");
    if (uuid.test(key ?? "")) {
      const slot = slots(enrollment).find(({ id }) => id === key);
      if (operation === "item" && !slot && pageKey && /^\d{1,6}$/.test(pageKey)) return trainingScreen(enrollment, Number(pageKey), originKey === "p" ? "profile" : "settings");
      if (operation === "item" && slot) return screen(describe(slot),
        [button("Изменить", "train:edit:" + key + (pageKey && /^\d{1,6}$/.test(pageKey) ? ":" + pageKey + ":" + (originKey === "p" ? "p" : "s") : "")), button("Удалить", "train:remove:" + key + (pageKey && /^\d{1,6}$/.test(pageKey) ? ":" + pageKey + ":" + (originKey === "p" ? "p" : "s") : ""), "danger")], [button("Назад", pageKey && /^\d{1,6}$/.test(pageKey) ? "train:page:" + pageKey + ":" + (originKey === "p" ? "p" : "s") : "training")]);
      if (operation === "remove" && slot) return screen("Удалить тренировку " + describe(slot) + "?",
        [button("Подтвердить удаление", "train:delete:" + key, "danger")], [button("Назад", "train:item:" + key + (pageKey && /^\d{1,6}$/.test(pageKey) ? ":" + pageKey + ":" + (originKey === "p" ? "p" : "s") : ""))]);
      if (operation === "delete") {
        removeSlot(id, key);
        return trainingScreen(enrollment);
      }
    }
    return screen("Откройте профиль или расписание, чтобы продолжить.", [profileButton, training], [menu]);
  }
  return { profile, slots, saveField, saveSlot, removeSlot, handle };
}
