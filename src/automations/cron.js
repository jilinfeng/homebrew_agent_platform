const minuteMs = 60000;
const maxObservationGapMs = 5000;

// Five-field Cron has minute precision. Only consider a boundary crossed while this scheduler was polling.
export function crossedCronMinute(previous, now) {
  if (!previous) return false;
  const gap = now.getTime() - previous.getTime();
  return gap > 0 && gap <= maxObservationGapMs
    && Math.floor(now.getTime() / minuteMs) > Math.floor(previous.getTime() / minuteMs);
}

export function cronOccurrence(queue, task, observedAt, now) {
  const from = new Date(Math.max(observedAt.getTime(), task.cron_after.getTime()));
  if (from >= now) return null;
  const [occurrence] = queue.previewSchedule(task.cron, { tz: task.timezone, count: 1, from });
  return occurrence && occurrence <= now ? occurrence : null;
}
