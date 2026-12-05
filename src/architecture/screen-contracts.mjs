// Static navigation context. Runtime responses, buttons and access decisions are observed separately.
const entries = [
 ['start','navigation','Приветствие и вход в основные разделы','all','нет','неизвестное действие может не вернуть экран','dialog'],
 ['about','navigation','Программа курса','all','start','нет','dialog'],
 ['course','course','Программа или состояние курса участника','contextual','start','для аккаунта без доступа показывается программа','blocks,dialog'],
 ['rules','navigation','Правила прохождения','all','start','нет','dialog'],
 ['rules-settings','navigation','Правила из настроек','all','settings','нет','dialog'],
 ['demo','course','Бесплатный урок','all','start','сообщение о недоступном медиа','dialog'],
 ['buy','purchase','Предложение покупки','eligible','start','при наличии доступа или запрете покупки показывается отказ','dialog'],
 ['payment-options','purchase','Выбор способа ввода промокода','eligible','buy','ошибка права покупки','dialog'],
 ['promo','purchase','Форма промокода','eligible','payment-options','ошибка или повторный ввод','dialog'],
 ['checkout','purchase','Тестовый счёт и выбор роли','eligible','payment-options','ошибка права покупки или существующий счёт','dialog'],
 ['my-order','purchase','Статус родительского заказа','all','settings','экран отсутствующего заказа','dialog'],
 ['receipts','purchase','Сохранённые подтверждения','all','course','экран без подтверждений','dialog'],
 ['blocks','course','Список блоков и доступность','enrolled','course','отказ при отсутствии доступа','blocks'],
 ['family','family','Семейный доступ и приглашение','enrolled','course','отказ при отсутствии доступа','family'],
 ['profile','profile','Профиль участника','enrolled','course','отказ при отсутствии доступа','profile'],
 ['training','profile','Расписание тренировок','enrolled','profile','отказ при отсутствии доступа','profile'],
 ['settings','reminders','Настройки участника','contextual','start','состав зависит от доступа','reminders'],
 ['preferences','reminders','Настройки уведомлений','enrolled','settings','отказ при отсутствии доступа','reminders'],
 ['habits','habits','Список привычек','enrolled','course','отказ при отсутствии доступа','reminders'],
 ['help','support','Начальная справка','all','start','нет','dialog'],
];
export const screenContracts = entries.map(([id,subsystemId,purpose,access,back,fallback,owners])=>({
 id,action:id,subsystemId,purpose,params:{action:id,input:'зависит от активной формы'},
 access,back,fallback,status:'documented-only',sources:owners.split(',').map(name=>`src/learning/${name}.mjs`),
 visible:'Кнопки и текст определяются обработчиком для текущего аккаунта; наблюдайте runtime.',
 edges:'Исходящие действия берутся из фактической клавиатуры, динамические callback не разворачиваются статически.'
}));
