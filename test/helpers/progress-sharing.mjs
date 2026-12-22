export const consent = '## 2. Согласие спортсмена на предоставление сводки и уведомлений о прогрессе родителю\n\nМне исполнилось 14 лет. Тестовый текст.';
export const legalDocuments = () => ({status:'draft', documents:{consent}});
export const grantSummary = (family,id) => family.sharing.decide(id,family.sharing.state(id).revision,'allow14plus');
