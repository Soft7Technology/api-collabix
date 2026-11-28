export interface DateRange {
  startDate?: string;
  endDate?: string;
}

export function isStrictDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function validateDateRange(range: DateRange): string | null {
  if (range.startDate !== undefined && !isStrictDate(range.startDate)) {
    return "startDate must be a valid date in YYYY-MM-DD format";
  }
  if (range.endDate !== undefined && !isStrictDate(range.endDate)) {
    return "endDate must be a valid date in YYYY-MM-DD format";
  }
  if (range.startDate && range.endDate && range.startDate > range.endDate) {
    return "startDate must be on or before endDate";
  }
  return null;
}

export function nextDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}
