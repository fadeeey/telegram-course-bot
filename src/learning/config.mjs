import { releaseLessons } from '../course-release.mjs';
const practices = {
  "lesson-1": ["reflection", "Выбрать одну посильную задачу"],
  "lesson-2": ["observation", "Заметить волнение и выбрать ближайший шаг"],
  "lesson-3": ["training", "Вернуть внимание к ориентиру"],
  "lesson-4": ["repetition", "Попробовать свою стартовую последовательность"],
  "lesson-5": ["reflection", "Выбрать следующий шаг после попытки"],
  "lesson-6": ["training", "Сформулировать конкретную просьбу о поддержке"],
};
export const lessonEmoji = id => ({'lesson-1':'🎯','lesson-2':'🌬️','lesson-3':'👀','lesson-4':'⛷️','lesson-5':'🔄','lesson-6':'🤝'}[id] ?? '📚');
export const learningLessons = releaseLessons.map((lesson, index) => ({
  ...lesson, title: `Блок ${index + 1}`, topic: lesson.title, clip: lesson.clip ?? lesson.id,
  type: 'video', practiceType: practices[lesson.id][0], habit: practices[lesson.id][1], version: 1,
}));
export const learningConfig = {
  environment: 'learning-preview', tariffVersion: 1, catalogVersion: 1, standardPrice: 399900, amdPrice: 299900,
  orderTtlMs: 30 * 60_000, promoAttemptLimit: 5, promoAttemptWindowMs: 15 * 60_000,
  zone: 'Europe/Moscow', trainingSlots: [], pauseMs: 168 * 60 * 60_000,
  catalog: learningLessons, lessons: learningLessons, sources: ['amd', 'direct', 'telegram', 'site'],
  // The worker may dispatch throughout the 22:00 minute. Quiet hours start inclusively.
  quietStart: 22 * 60 + 1, quietEnd: 9 * 60, reminderHour: 18 * 60, maxWeeklyReminders: 3,
  trainingBeforeMinutes: 35, trainingAfterMinutes: 60, marketingDays: [2, 7],
};
export const defaultConfig = learningConfig;
export const catalog = learningLessons;
