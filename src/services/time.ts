import { addDays, format as formatGregorian, isValid, parseISO } from 'date-fns';
import { format as formatJalali, getDate, getMonth, getYear } from 'date-fns-jalali';
import { faIR } from 'date-fns-jalali/locale';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';

export const TEHRAN_TIME_ZONE = 'Asia/Tehran';

export const DEFAULT_TIME_BLOCK_MINUTES = 60;
export const DEFAULT_TIME_BLOCK_DURATION_MS = DEFAULT_TIME_BLOCK_MINUTES * 60 * 1000;

export const addDefaultTimeBlockDuration = (start: Date): Date =>
  new Date(start.getTime() + DEFAULT_TIME_BLOCK_DURATION_MS);

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'] as const;

export const toPersianDigits = (input: string): string =>
  input.replace(/[0-9]/g, (digit) => PERSIAN_DIGITS[Number(digit)] ?? digit);

export interface GregorianContext {
  date: string;
  time: string;
  weekday: string;
  dateTime: string;
}

export interface JalaliContext {
  date: string;
  weekday: string;
  year: number;
  month: number;
  day: number;
  time: string;
  display: string;
}

export interface TemporalContext {
  timeZone: string;
  iso: string;
  gregorian: GregorianContext;
  jalali: JalaliContext;
  prompt: string;
}

const resolveDate = (value: Date | string): Date => {
  const date = typeof value === 'string' ? parseISO(value) : value;

  if (!isValid(date)) {
    throw new RangeError(`Invalid date value: "${String(value)}"`);
  }

  return date;
};

const buildJalaliDisplay = (zonedDate: Date): string => {
  const datePart = formatJalali(zonedDate, 'EEEE d MMMM yyyy', { locale: faIR });
  const timePart = formatJalali(zonedDate, 'HH:mm', { locale: faIR });

  return `${toPersianDigits(datePart)} — ساعت ${toPersianDigits(timePart)}`;
};

export interface ZonedDayRange {
  start: Date;
  end: Date;
}

export const getZonedDateKey = (
  value: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => formatGregorian(toZonedTime(resolveDate(value), timeZone), 'yyyy-MM-dd');

export const getZonedDayRange = (
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
  dayOffset = 0,
): ZonedDayRange => {
  const base = parseISO(`${getZonedDateKey(now, timeZone)}T00:00:00`);
  const startKey = formatGregorian(addDays(base, dayOffset), 'yyyy-MM-dd');
  const endKey = formatGregorian(addDays(base, dayOffset + 1), 'yyyy-MM-dd');

  return {
    start: fromZonedTime(`${startKey}T00:00:00`, timeZone),
    end: fromZonedTime(`${endKey}T00:00:00`, timeZone),
  };
};

export const getZonedTimeOnDay = (
  now: Date,
  timeZone: string,
  dayOffset: number,
  hour: number,
  minute = 0,
): Date => {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError(`Hour must be an integer between 0 and 23, received ${hour}`);
  }

  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new RangeError(`Minute must be an integer between 0 and 59, received ${minute}`);
  }

  const base = parseISO(`${getZonedDateKey(now, timeZone)}T00:00:00`);
  const dayKey = formatGregorian(addDays(base, dayOffset), 'yyyy-MM-dd');
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;

  return fromZonedTime(`${dayKey}T${time}`, timeZone);
};

export const formatJalaliDate = (
  value: Date | string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string =>
  toPersianDigits(
    formatJalali(toZonedTime(resolveDate(value), timeZone), 'EEEE d MMMM yyyy', {
      locale: faIR,
    }),
  );

export const formatJalaliTime = (
  value: Date | string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string =>
  toPersianDigits(
    formatJalali(toZonedTime(resolveDate(value), timeZone), 'HH:mm', { locale: faIR }),
  );

export const formatJalaliDisplay = (
  isoString: string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  const parsed = parseISO(isoString);

  if (!isValid(parsed)) {
    throw new RangeError(`Invalid ISO date string: "${isoString}"`);
  }

  return buildJalaliDisplay(toZonedTime(parsed, timeZone));
};

export const formatDisplayDate = (
  value: Date | string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => formatGregorian(toZonedTime(resolveDate(value), timeZone), 'EEEE, d MMMM yyyy');

export const formatDisplayTime = (
  value: Date | string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => formatGregorian(toZonedTime(resolveDate(value), timeZone), 'HH:mm');

export const formatDisplayDateTime = (
  value: Date | string,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => `${formatDisplayDate(value, timeZone)} · ${formatDisplayTime(value, timeZone)}`;

export const getTemporalContext = (
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): TemporalContext => {
  if (!isValid(now)) {
    throw new RangeError('getTemporalContext received an invalid Date');
  }

  const zoned = toZonedTime(now, timeZone);

  const gregorianDate = formatGregorian(zoned, 'yyyy-MM-dd');
  const gregorianTime = formatGregorian(zoned, 'HH:mm');
  const gregorianWeekday = formatGregorian(zoned, 'EEEE');

  const jalaliDate = formatJalali(zoned, 'yyyy/MM/dd', { locale: faIR });
  const jalaliWeekday = formatJalali(zoned, 'EEEE', { locale: faIR });
  const jalaliTime = toPersianDigits(formatGregorian(zoned, 'HH:mm'));
  const jalaliDisplay = buildJalaliDisplay(zoned);

  const gregorian: GregorianContext = {
    date: gregorianDate,
    time: gregorianTime,
    weekday: gregorianWeekday,
    dateTime: `${gregorianDate} ${gregorianTime}`,
  };

  const jalali: JalaliContext = {
    date: jalaliDate,
    weekday: jalaliWeekday,
    year: getYear(zoned),
    month: getMonth(zoned) + 1,
    day: getDate(zoned),
    time: jalaliTime,
    display: jalaliDisplay,
  };

  const iso = now.toISOString();

  const prompt = [
    `Current temporal context (${timeZone}):`,
    `- Gregorian: ${gregorian.weekday}, ${gregorian.dateTime}`,
    `- Jalali: ${jalali.weekday}, ${jalali.date}`,
    `- Display: ${jalali.display}`,
    `- UTC: ${iso}`,
    'Use the Jalali calendar for Farsi output and the Gregorian calendar for English output.',
  ].join('\n');

  return { timeZone, iso, gregorian, jalali, prompt };
};
