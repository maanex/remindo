declare module "cordo" {
  export type DynamicTypes = {
    Route: `command/remindme` | `command/reminders` | `utils/with-local-true/${string}` | `reminders/${string}/cancel` | `reminders/${string}/snooze` | `reminders/${string}/subscribe` | `reminders/${string}/unsubscribe` | `command/define` | `command/xkcd` | `reminders/ical-links` | `command/tasks` | `reminders/${string}/snooze/${string}` | `reminders/${string}/to-task` | `tasks/${string}/toggle` | `tasks/page/${string}` | `reminders/${string}/end` | `reminders/${string}/restart/${string}` | `reminders/${string}/send-to-dm`
  }
}
