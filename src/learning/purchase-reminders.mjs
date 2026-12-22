// A future campaign needs its own explicit opt-in and delivery keys.
// Re-enabling learning reminders cannot revive the retired 2/7-day campaign.
export const purchaseReminderSeries = null;
export const currentPurchaseReminder = data =>
  Boolean(purchaseReminderSeries && data?.series === purchaseReminderSeries);
