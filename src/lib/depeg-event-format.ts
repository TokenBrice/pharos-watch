import { formatLongDate } from "@shared/lib/format";

export function formatEventLongDate(seconds: number): string {
  return formatLongDate(new Date(seconds * 1000), { utc: true });
}

export function formatEventUtcTime(seconds: number): string {
  const time = new Date(seconds * 1000).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  });
  return `${time} UTC`;
}

export function formatEventTimestamp(seconds: number, includeTime: boolean): string {
  const date = formatEventLongDate(seconds);
  return includeTime ? `${date} at ${formatEventUtcTime(seconds)}` : date;
}
