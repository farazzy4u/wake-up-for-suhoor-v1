import { useState, useEffect, useRef } from 'react';
import { Clock, MapPin, Loader2, Star } from 'lucide-react';
import moonIcon from '@assets/moon.svg';
import lanternIcon from '@assets/lantern.svg';
import datesIcon from '@assets/dates.svg';

interface SleepCycle {
  cycles: number;
  duration: number;
  totalDuration: number;
  wakeTime: Date;
}

interface SleepSchedule {
  bedTime: Date;
  sleepCycles: SleepCycle[];
}

interface PrayerTimes {
  Fajr: string;
  Dhuhr: string;
  Asr: string;
  Maghrib: string;
  Isha: string;
  timezone: string;
  method: {
    name: string;
  };
  // Calendar date of the Fajr this plan is anchored to, YYYY-MM-DD
  // in the location's timezone. Not "tomorrow" by assumption: after
  // midnight, the next Fajr is today, not tomorrow.
  fajrDate: string;
}

interface Location {
  city: string;
  country: string;
  state?: string;
  latitude?: number;
  longitude?: number;
  displayName?: string;
}

interface PlaceSuggestion {
  placeId: number;
  city: string;
  state?: string;
  country: string;
  latitude: number;
  longitude: number;
  displayName: string;
}

interface HijriDate {
  day: string;
  month: {
    en: string;
    ar: string;
  };
  year: string;
}

const MILLISECONDS_IN_MINUTE = 60000;

// Saved on this device, so a visitor only has to enter their city once.
// Anything unparseable (or unavailable, e.g. private browsing) falls back
// to the original Chicago defaults instead of breaking the page.
function loadStoredLocation(): Location {
  try {
    const stored = localStorage.getItem('suhoor-location');
    if (stored) {
      const parsed = JSON.parse(stored) as Partial<Location>;
      if (parsed.city && parsed.country) {
        return {
          city: parsed.city,
          country: parsed.country,
          state: parsed.state,
          latitude: parsed.latitude,
          longitude: parsed.longitude,
          displayName: parsed.displayName,
        };
      }
    }
  } catch {
    // Ignore storage errors and use the defaults below.
  }
  return { city: 'Chicago', country: 'USA', displayName: 'Chicago, USA' };
}

function placeDisplayName(city: string, state: string | undefined, country: string): string {
  return [city, state, country].filter(Boolean).join(', ');
}

// Nominatim place search, filtered to places (not streets or businesses)
// so a name like Dublin returns every Dublin, each with its own
// state/country line for the user to pick from. Coordinates stay hidden:
// they are only used in the background for the prayer-times call.
async function searchPlaces(query: string, signal: AbortSignal): Promise<PlaceSuggestion[]> {
  const response = await fetch(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=10&q=${encodeURIComponent(query)}`,
    { signal, headers: { Accept: 'application/json' } }
  );
  const data = await response.json();
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const suggestions: PlaceSuggestion[] = [];
  for (const item of data) {
    const address = item.address ?? {};
    const city = address.city || address.town || address.village || address.municipality || address.county;
    const country = address.country;
    if (!city || !country) continue;
    const latitude = Number(item.lat);
    const longitude = Number(item.lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    const key = `${city}|${address.state ?? ''}|${country}|${latitude}|${longitude}`;
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push({
      placeId: Number(item.place_id),
      city,
      state: address.state,
      country,
      latitude,
      longitude,
      displayName: placeDisplayName(city, address.state, country),
    });
  }
  return suggestions;
}

function loadStoredSchool(): number {
  try {
    const stored = localStorage.getItem('suhoor-school');
    if (stored === '1') return 1;
  } catch {
    // Ignore storage errors and use the Shafi default below.
  }
  return 0;
}

function loadStoredBedTime(): Date {
  const now = new Date();
  now.setHours(22, 0, 0, 0);
  try {
    const stored = localStorage.getItem('suhoor-bedtime');
    if (stored) {
      const [hours, minutes] = stored.split(':').map(Number);
      if (Number.isFinite(hours) && Number.isFinite(minutes)) {
        now.setHours(hours, minutes, 0, 0);
      }
    }
  } catch {
    // Ignore storage errors and use the 10 PM default.
  }
  return now;
}

function calculateSleepCycles(bedTime: Date): SleepCycle[] {
  const cycles: SleepCycle[] = [];
  const cycleLength = 90;
  const fallAsleepBuffer = 15;
  const sleepStartTime = new Date(bedTime.getTime() + fallAsleepBuffer * 60000);

  for (let i = 2; i <= 6; i++) {
    const durationMinutes = i * cycleLength;
    const totalDuration = fallAsleepBuffer + durationMinutes;
    const wakeTime = new Date(sleepStartTime.getTime() + durationMinutes * 60000);
    
    cycles.push({
      cycles: i,
      duration: durationMinutes / 60,
      totalDuration: totalDuration / 60,
      wakeTime,
    });
  }
  
  return cycles;
}

function formatDuration(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Duration in minutes, quantized to hours + minutes so a human does not
// have to divide a triple-digit minute count in their head (289 min ->
// 4h 49m, not 289 min). Written with h/m, not a colon, so it cannot be
// mistaken for a clock time like 4:49 AM. Under 60 minutes stays as minutes.
function formatMinutesDuration(totalMinutes: number): string {
  const abs = Math.abs(totalMinutes);
  if (abs < 60) return `${abs} min`;
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Privacy-friendly analytics: anonymous event names only, no values.
// No city, coordinates, bedtime, or wake time is ever sent. If Umami is
// not loaded (or the website ID is still a placeholder), this is a no-op.
function trackEvent(name: string) {
  try {
    const umami = (window as unknown as { umami?: { track?: (eventName: string) => void } }).umami;
    umami?.track?.(name);
  } catch {
    // Analytics must never break the app.
  }
}

// P0 date/timezone helpers (committee audit, Nov 2026).
// The old code fetched *today's* Fajr and applied it to tomorrow,
// and built every date in the browser's timezone, ignoring the
// location timezone. It also anchored every bedtime to "today",
// which is why a 12:08 AM bedtime gave "1460 min before Fajr"
// (BUG-05): that bedtime and the Fajr it belonged to were a full
// day apart. These helpers fix all three in one place.
//
// A wall time (HH:MM on a calendar date, in an IANA timezone) is
// converted to a real instant, so a Fajr at 05:30 in Asia/Kolkata
// is 00:00 UTC, not 05:30 in the browser's timezone. Verified in
// /tmp/p0-prototype.mjs: Chicago DST, Hyderabad, and the BUG-05
// 00:08 -> 06:23 wake, 20 min before a 06:43 Fajr, all pass.
function tzOffsetMs(timezone: string, date: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

function wallTimeToInstant(dateISO: string, timeHHMM: string, timezone: string): Date {
  const [y, mo, d] = dateISO.split('-').map(Number);
  const [hh, mm] = timeHHMM.split(':').map(Number);
  try {
    let guess = Date.UTC(y, mo - 1, d, hh, mm);
    for (let i = 0; i < 2; i++) {
      guess = Date.UTC(y, mo - 1, d, hh, mm) - tzOffsetMs(timezone, new Date(guess));
    }
    return new Date(guess);
  } catch {
    // Unknown timezone: fall back to the browser's local interpretation.
    const fallback = new Date(y, mo - 1, d, hh, mm);
    return fallback;
  }
}

function formatInstant(date: Date, timezone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(date);
  } catch {
    return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  }
}

function formatInstant24(date: Date, timezone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? '00';
    return `${get('hour')}:${get('minute')}`;
  } catch {
    return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
  }
}

function datePartsInZone(date: Date, timezone?: string): { year: number; month: number; day: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value ?? 0);
    return { year: get('year'), month: get('month'), day: get('day') };
  } catch {
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
  }
}

function formatDateISO(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatDateDDMMYYYY(date: Date, timezone?: string): string {
  const p = datePartsInZone(date, timezone);
  return `${String(p.day).padStart(2, '0')}-${String(p.month).padStart(2, '0')}-${p.year}`;
}

function gregorianDDMMYYYYToISO(ddmmyyyy: string): string {
  const [d, m, y] = ddmmyyyy.split('-');
  return `${y}-${m}-${d}`;
}

function addDaysISO(dateISO: string, days: number): string {
  const d = new Date(`${dateISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Anchor a bedtime / wake time (HH:MM) to a Fajr date. Evening
// times (12:00 and later) belong to the night *before* Fajr;
// after-midnight times belong to the *same* morning as Fajr.
// That one rule is the BUG-05 fix: 00:08 on the Fajr date, not
// 00:08 on the previous day, 24 hours early.
function anchorTimeToFajrDate(hours: number, minutes: number, fajrDateISO: string, timezone: string): Date {
  const dateISO = hours >= 12 ? addDaysISO(fajrDateISO, -1) : fajrDateISO;
  return wallTimeToInstant(dateISO, `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`, timezone);
}

// A prayer wall time (HH:MM, in the location's timezone) shown as
// a 12-hour clock time. Pure string formatting on purpose: turning
// it into a Date in the browser's timezone would move it by the
// timezone difference.
function formatPrayerTime(timeStr: string): string {
  const [hours, minutes] = timeStr.split(':').map(Number);
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

function formatGregorianDate(date: Date): string {
  const tomorrow = new Date(date);
  tomorrow.setDate(tomorrow.getDate() + 1);

  return tomorrow.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  });
}

function formatFajrDate(date: Date, timezone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    }).format(date);
  } catch {
    return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }
}

function App() {
  const [currentTime, setCurrentTime] = useState(new Date());
  const [bedTime, setBedTime] = useState<Date>(loadStoredBedTime);

  const [location, setLocation] = useState<Location>(loadStoredLocation);
  const [school, setSchool] = useState<number>(loadStoredSchool);
  const [searchQuery, setSearchQuery] = useState(
    () => loadStoredLocation().displayName ?? 'Chicago, USA'
  );
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [prayerTimes, setPrayerTimes] = useState<PrayerTimes | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    type: 'API' | 'LOCATION' | 'GENERAL';
    message: string;
  } | null>(null);

  const [hijriDate, setHijriDate] = useState<HijriDate | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  // Reverse bedtime planner (UX flow, Nov 2026): instead of "I go to
  // bed at X, when should I wake?", "I want to wake at X, when should
  // I go to bed?" Sleep target is actual sleep, not time in bed:
  // bedtime = wake time - target - 15 min fall-asleep buffer.
  const [plannerMode, setPlannerMode] = useState<'bedtime' | 'wake'>(() => {
    try {
      return localStorage.getItem('suhoor-planner-mode') === 'wake' ? 'wake' : 'bedtime';
    } catch {
      return 'bedtime';
    }
  });
  const [desiredWakeTime, setDesiredWakeTime] = useState('04:30');
  const [desiredWakeTouched, setDesiredWakeTouched] = useState(false);
  const [sleepTargetMinutes, setSleepTargetMinutes] = useState(480);

  // Remember the visitor's choices on this device.
  useEffect(() => {
    try {
      localStorage.setItem('suhoor-location', JSON.stringify(location));
    } catch {
      // Storage is a convenience, not a requirement.
    }
  }, [location]);

  // Smart search: wait 400ms after the user stops typing before
  // calling Nominatim (free, no key, no cost). That keeps us well
  // inside Nominatim's 1-request-per-second policy while the list
  // still narrows with every extra letter typed.
  useEffect(() => {
    const query = searchQuery.trim();
    if (query.length < 3) {
      setSuggestions([]);
      setSearching(false);
      return;
    }
    // Don't re-search the place the user already picked.
    if (query === (location.displayName ?? placeDisplayName(location.city, location.state, location.country))) {
      searchAbortRef.current?.abort();
      setSuggestions([]);
      return;
    }
    setSearching(true);
    setSearchError(null);
    const timer = setTimeout(async () => {
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;
      try {
        const results = await searchPlaces(query, controller.signal);
        setSuggestions(results);
        trackEvent(results.length > 0 ? 'search_results_shown' : 'search_no_results');
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setSearchError('Place search is unavailable right now. Please try again.');
          setSuggestions([]);
        }
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [searchQuery, location]);

  useEffect(() => {
    try {
      localStorage.setItem('suhoor-school', String(school));
    } catch {
      // Storage is a convenience, not a requirement.
    }
  }, [school]);

  useEffect(() => {
    try {
      localStorage.setItem('suhoor-planner-mode', plannerMode);
    } catch {
      // Storage is a convenience, not a requirement.
    }
  }, [plannerMode]);

  useEffect(() => {
    try {
      const time = `${bedTime.getHours().toString().padStart(2, '0')}:${bedTime.getMinutes().toString().padStart(2, '0')}`;
      localStorage.setItem('suhoor-bedtime', time);
    } catch {
      // Storage is a convenience, not a requirement.
    }
  }, [bedTime]);

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    async function fetchPrayerTimes() {
      setLoading(true);
      setError(null);
      try {
        // P0: fetch Fajr for the actual target date, not today's Fajr
        // reused for tomorrow. Aladhan takes the date in the path:
        // /timingsByCity/DD-MM-YYYY and /timings/DD-MM-YYYY.
        // Fetch today and tomorrow (browser dates), then pick the
        // next Fajr that is still in the future. After midnight that
        // is today's Fajr; in the evening it is tomorrow's. Fetching
        // both also covers a location timezone that is a day ahead
        // of (or behind) the browser.
        const fetchForDate = async (dateDDMMYYYY: string) => {
          const timingsUrl = location.latitude !== undefined && location.longitude !== undefined
            ? `https://api.aladhan.com/v1/timings/${dateDDMMYYYY}?latitude=${location.latitude}&longitude=${location.longitude}&method=2&school=${school}`
            : `https://api.aladhan.com/v1/timingsByCity/${dateDDMMYYYY}?city=${encodeURIComponent(location.city)}&country=${encodeURIComponent(location.country)}&method=2&school=${school}`;
          const response = await fetch(timingsUrl);
          return response.json();
        };
        const now = new Date();
        const todayStr = formatDateDDMMYYYY(now);
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowStr = formatDateDDMMYYYY(tomorrow);
        const [todayData, tomorrowData] = await Promise.all([
          fetchForDate(todayStr).catch(() => null),
          fetchForDate(tomorrowStr).catch(() => null),
        ]);
        const candidates = [todayData, tomorrowData].filter(
          (d): d is typeof todayData & { data: { timings: { Fajr: string }; meta: { timezone: string }; date: { gregorian: { date: string } } } } =>
            !!d && d.code === 200 && d.status === 'OK' && !!d.data?.timings?.Fajr
        );
        if (candidates.length === 0) {
          // Fall back to the old undated call once, rather than
          // showing nothing if the dated endpoint is unavailable.
          const fallbackUrl = location.latitude !== undefined && location.longitude !== undefined
            ? `https://api.aladhan.com/v1/timings?latitude=${location.latitude}&longitude=${location.longitude}&method=2&school=${school}`
            : `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(location.city)}&country=${encodeURIComponent(location.country)}&method=2&school=${school}`;
          const fallbackResponse = await fetch(fallbackUrl);
          const fallback = await fallbackResponse.json();
          if (fallback.code !== 200 || fallback.status !== 'OK' || !fallback.data?.timings?.Fajr) {
            trackEvent('times_loaded_error');
            setError({
              type: 'API',
              message: 'Could not find prayer times for this location. Please verify city and country.'
            });
            return;
          }
          candidates.push(fallback);
        }
        // Pick the next Fajr in the future. A candidate whose
        // gregorian date is missing (fallback) is treated as tomorrow.
        const nowMs = Date.now();
        let chosen = candidates[candidates.length - 1];
        for (const candidate of candidates) {
          const tz = candidate.data.meta.timezone as string;
          const dateISO = candidate.data.date?.gregorian?.date
            ? gregorianDDMMYYYYToISO(candidate.data.date.gregorian.date as string)
            : formatDateISO(...Object.values(datePartsInZone(new Date(nowMs + 86400000), tz)) as [number, number, number]);
          const fajrInstant = wallTimeToInstant(dateISO, candidate.data.timings.Fajr as string, tz);
          if (fajrInstant.getTime() > nowMs) {
            chosen = candidate;
            break;
          }
        }
        trackEvent('times_loaded_success');
        const chosenDateISO = chosen.data.date?.gregorian?.date
          ? gregorianDDMMYYYYToISO(chosen.data.date.gregorian.date as string)
          : formatDateISO(...Object.values(datePartsInZone(new Date(nowMs + 86400000), chosen.data.meta.timezone as string)) as [number, number, number]);
        setPrayerTimes({
          Fajr: chosen.data.timings.Fajr,
          Dhuhr: chosen.data.timings.Dhuhr,
          Asr: chosen.data.timings.Asr,
          Maghrib: chosen.data.timings.Maghrib,
          Isha: chosen.data.timings.Isha,
          timezone: chosen.data.meta.timezone,
          method: chosen.data.meta.method,
          fajrDate: chosenDateISO,
        });
      } catch {
        trackEvent('times_loaded_error');
        setError({
          type: 'GENERAL',
          message: 'Failed to fetch prayer times. Please check your internet connection.'
        });
      } finally {
        setLoading(false);
      }
    }

    fetchPrayerTimes();
  }, [location, retryCount, school]);

  useEffect(() => {
    async function fetchHijriDate() {
      try {
        // Hijri date for the Fajr date this plan is anchored to,
        // not always tomorrow.
        const target = prayerTimes?.fajrDate
          ? (() => { const [y, m, d] = prayerTimes.fajrDate.split('-'); return `${d}-${m}-${y}`; })()
          : getTomorrowDate();
        const response = await fetch(
          `https://api.aladhan.com/v1/gToH/${target}`
        );
        const data = await response.json();
        if (data.code === 200 && data.data) {
          setHijriDate(data.data.hijri);
        }
      } catch (err) {
        console.error('Failed to fetch Hijri date:', err);
      }
    }

    fetchHijriDate();
  }, [prayerTimes?.fajrDate]);

  // --- P0: Fajr, bedtime and wake times, all anchored to the same
  // Fajr date, in the location's timezone. ---
  const displayTimezone = prayerTimes?.timezone;
  const browserTimezone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; }
  })();
  const timezoneMismatch = !!displayTimezone && !!browserTimezone && displayTimezone !== browserTimezone;

  // Fajr instant for the target date, in the location's timezone.
  const fajrTime = prayerTimes
    ? wallTimeToInstant(prayerTimes.fajrDate, prayerTimes.Fajr, prayerTimes.timezone)
    : null;
  const fajrLabel = (() => {
    if (!prayerTimes || !fajrTime) return 'Tomorrow';
    const todayInZone = datePartsInZone(new Date(), prayerTimes.timezone);
    const fajrInZone = datePartsInZone(fajrTime, prayerTimes.timezone);
    return todayInZone.year === fajrInZone.year && todayInZone.month === fajrInZone.month && todayInZone.day === fajrInZone.day
      ? 'Today' : 'Tomorrow';
  })();

  // Effective bedtime: the bedtime HH:MM anchored to the Fajr date
  // (evening = night before Fajr, after midnight = same morning).
  // This is what fixes BUG-05; the raw bedTime Date's calendar day
  // is no longer used for any calculation.
  const effectiveBedTime = prayerTimes
    ? anchorTimeToFajrDate(bedTime.getHours(), bedTime.getMinutes(), prayerTimes.fajrDate, prayerTimes.timezone)
    : bedTime;

  const sleepSchedule: SleepSchedule = {
    bedTime: effectiveBedTime,
    sleepCycles: calculateSleepCycles(effectiveBedTime),
  };

  // Reverse planner: desired wake time anchored to the Fajr date,
  // bedtime = wake - sleep target - 15 min buffer.
  const desiredWakeInstant = prayerTimes
    ? (() => { const [h, m] = desiredWakeTime.split(':').map(Number); return anchorTimeToFajrDate(h, m, prayerTimes.fajrDate, prayerTimes.timezone); })()
    : null;
  const reverseBedtimeInstant = desiredWakeInstant
    ? new Date(desiredWakeInstant.getTime() - (sleepTargetMinutes + 15) * MILLISECONDS_IN_MINUTE)
    : null;
  const reverseMinutesToFajr = fajrTime && desiredWakeInstant
    ? Math.floor((fajrTime.getTime() - desiredWakeInstant.getTime()) / MILLISECONDS_IN_MINUTE)
    : null;
  const reverseWindow = reverseMinutesToFajr === null ? null
    : reverseMinutesToFajr >= 20 && reverseMinutesToFajr <= 90 ? 'suggested'
    : reverseMinutesToFajr > 0 && reverseMinutesToFajr < 20 ? 'tight'
    : reverseMinutesToFajr <= 0 ? 'late' : 'early';
  const reverseBedtimePassed = reverseBedtimeInstant ? reverseBedtimeInstant.getTime() < currentTime.getTime() : false;
  const sleepTargetOptions = [420, 450, 480, 540];

  // Default the reverse wake time to 60 minutes before Fajr, once,
  // so it is sensible for any location instead of a fixed 04:30
  // that could be after Fajr in summer or hours early in winter.
  useEffect(() => {
    if (fajrTime && !desiredWakeTouched) {
      const defaultWake = new Date(fajrTime.getTime() - 60 * MILLISECONDS_IN_MINUTE);
      setDesiredWakeTime(formatInstant24(defaultWake, displayTimezone));
    }
    // Only when Fajr first loads; the user changing it must win.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fajrTime]);

  const handleBedTimeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const timeValue = event.target.value;
    
    if (timeValue) {
      const [hours, minutes] = timeValue.split(':').map(Number);
      const newBedTime = new Date();
      newBedTime.setHours(hours, minutes, 0, 0);
      setBedTime(newBedTime);
      trackEvent('bedtime_changed');
    }
  };

  const handlePlaceSelect = (place: PlaceSuggestion) => {
    trackEvent('search_place_selected');
    setLocation({
      city: place.city,
      state: place.state,
      country: place.country,
      latitude: place.latitude,
      longitude: place.longitude,
      displayName: place.displayName,
    });
    setSearchQuery(place.displayName);
    setSuggestions([]);
    setSearchOpen(false);
  };

  const getTomorrowDate = () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return `${tomorrow.getDate()}-${tomorrow.getMonth() + 1}-${tomorrow.getFullYear()}`;
  };

  const isNearFajr = fajrTime && Math.abs(currentTime.getTime() - fajrTime.getTime()) <= 30 * MILLISECONDS_IN_MINUTE;
  const moonIconPath = moonIcon;

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#071e1b] via-[#0d332a] to-[#14231a] text-[#f5f0e6] p-8">
      <div className="max-w-4xl mx-auto">
        <div className="text-center mb-12">
          <div className="flex items-center justify-center gap-3 mb-4">
            <img src={lanternIcon} alt="Moroccan lantern" className="w-10 h-10" />
            <h1 className="text-4xl font-serif font-bold tracking-wide text-[#d4af37]">Wake Up For Suhoor</h1>
            <img src={lanternIcon} alt="Moroccan lantern" className="w-10 h-10" />
          </div>
          <p className="text-[#d4af37]/90 text-lg mb-2">
            Plan your sleep schedule for a blessed Ramadan
          </p>
          <p className="inline-block px-4 py-1 rounded-full bg-[#d4af37]/10 border border-[#d4af37]/40 text-[#d4af37] text-sm font-medium tracking-wide mb-2">
            🪔 Suhoor nights • lantern light before Fajr
          </p>
          <div className="flex items-center justify-center gap-3 mb-2">
            <img src={datesIcon} alt="Dates for Suhoor" className="h-8 w-auto" />
            <span className="text-[#e9dcc3] text-sm">Dates on the table, night still quiet, Fajr ahead</span>
            <img src={datesIcon} alt="Dates for Suhoor" className="h-8 w-auto -scale-x-100" />
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="text-[#e9dcc3] text-sm font-medium">
              {hijriDate && `${hijriDate.day} ${hijriDate.month.en} ${hijriDate.year} AH`}
            </p>
            <p className="text-[#d4af37]/80 text-sm">
              {fajrTime ? formatFajrDate(fajrTime, displayTimezone) : formatGregorianDate(new Date())}
            </p>
          </div>
        </div>

        {/* UX flow: three steps, in order, so a first-time visitor
            knows what to do without reading the whole page. */}
        <ol className="grid gap-3 md:grid-cols-3 mb-8 text-sm">
          <li className="bg-[#122f28]/70 rounded-lg p-3 border border-[#d4af37]/40 flex gap-3 items-start">
            <span className="flex-shrink-0 w-6 h-6 rounded-full bg-[#d4af37] text-[#071e1b] font-bold flex items-center justify-center">1</span>
            <span><strong className="text-[#d4af37]">Pick your city.</strong><br /><span className="text-[#e9dcc3]/80">We fetch Fajr for that city, for the next Fajr, not just today.</span></span>
          </li>
          <li className="bg-[#122f28]/70 rounded-lg p-3 border border-[#d4af37]/40 flex gap-3 items-start">
            <span className="flex-shrink-0 w-6 h-6 rounded-full bg-[#d4af37] text-[#071e1b] font-bold flex items-center justify-center">2</span>
            <span><strong className="text-[#d4af37]">Check Fajr.</strong><br /><span className="text-[#e9dcc3]/80">That is the deadline your whole night is planned around.</span></span>
          </li>
          <li className="bg-[#122f28]/70 rounded-lg p-3 border border-[#d4af37]/40 flex gap-3 items-start">
            <span className="flex-shrink-0 w-6 h-6 rounded-full bg-[#d4af37] text-[#071e1b] font-bold flex items-center justify-center">3</span>
            <span><strong className="text-[#d4af37]">Plan your night.</strong><br /><span className="text-[#e9dcc3]/80">Start from your bedtime, or work backwards from the wake time you want.</span></span>
          </li>
        </ol>

        {timezoneMismatch && (
          <div className="mb-8 p-4 rounded-lg bg-yellow-100/95 border border-yellow-500 text-yellow-900 text-sm">
            <strong>Heads up on timezones:</strong> your device is in {browserTimezone}, but {location.city} is in {displayTimezone}.
            Times on this page are in {location.city}&rsquo;s time, so if you are not in {location.city}, these wake times are for someone there, not for your device clock.
          </div>
        )}

        <div className="grid gap-6 md:grid-cols-2 mb-8">
          <div className="bg-[#122f28]/70 backdrop-blur-sm rounded-xl p-6 shadow-lg border border-[#d4af37]/40 hover:border-[#d4af37] transition-colors">
            <div className="flex items-center gap-2 mb-6">
              <MapPin className="w-5 h-5 text-[#d4af37]" />
              <h2 className="text-xl font-semibold text-[#d4af37]">1. Location Settings</h2>
            </div>
            <div className="space-y-4">
              <div className="relative">
                <label htmlFor="place-search" className="block text-sm font-medium text-[#e9dcc3] mb-2">
                  Where are you?
                </label>
                <input
                  type="text"
                  id="place-search"
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setSearchOpen(true);
                  }}
                  onFocus={() => setSearchOpen(true)}
                  onBlur={() => setTimeout(() => setSearchOpen(false), 200)}
                  placeholder="Type a city, e.g. Dublin…"
                  autoComplete="off"
                  className="w-full bg-[#071e1b]/70 text-[#f5f0e6] px-4 py-2 rounded-lg border border-[#d4af37]/40 focus:ring-2 focus:ring-[#d4af37] focus:border-[#d4af37] focus:outline-none"
                />
                {searchOpen && (searching || suggestions.length > 0 || searchError || searchQuery.trim().length >= 3) && (
                  <div className="absolute z-10 mt-2 w-full rounded-lg border border-[#d4af37]/40 bg-[#0f2a2e] shadow-lg overflow-hidden">
                    {searching && (
                      <p className="px-4 py-3 text-sm text-[#e9dcc3]/80">Searching places…</p>
                    )}
                    {!searching && searchError && (
                      <p className="px-4 py-3 text-sm text-[#e9dcc3]/80">{searchError}</p>
                    )}
                    {!searching && !searchError && suggestions.length === 0 && searchQuery.trim().length >= 3 && (
                      <p className="px-4 py-3 text-sm text-[#e9dcc3]/80">
                        No places found. Try a larger nearby city.
                      </p>
                    )}
                    {!searching && suggestions.map((place) => (
                      <button
                        key={place.placeId}
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => handlePlaceSelect(place)}
                        className="block w-full text-left px-4 py-3 hover:bg-[#122f28] transition-colors"
                      >
                        <span className="block text-sm font-medium text-[#f5f0e6]">{place.city}</span>
                        <span className="block text-xs text-[#e9dcc3]/70">
                          {[place.state, place.country].filter(Boolean).join(', ')}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <p className="text-sm text-[#e9dcc3]">
                Showing times for: <span className="font-medium text-[#f5f0e6]">{location.displayName ?? placeDisplayName(location.city, location.state, location.country)}</span>
              </p>
              <p className="text-xs text-[#d4af37]/80">
                Pick a place from the list to update times. Saved on this device, so you only enter it once.
                Place search is free, by Nominatim / © OpenStreetMap contributors.
              </p>
            </div>
          </div>

          <div className="bg-[#122f28]/70 backdrop-blur-sm rounded-xl p-6 shadow-lg border border-[#d4af37]/40 hover:border-[#d4af37] transition-colors">
            <h2 className="text-xl font-semibold mb-4 text-[#d4af37]">2. Prayer Times</h2>
            <fieldset className="mb-6">
              <legend className="block text-sm font-medium text-[#e9dcc3] mb-2">Asr timing</legend>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-sm text-[#e9dcc3] cursor-pointer">
                  <input
                    type="radio"
                    name="asr-school"
                    value="0"
                    checked={school === 0}
                    onChange={() => { setSchool(0); trackEvent('school_shafi'); }}
                    className="accent-[#d4af37]"
                  />
                  Shafi
                </label>
                <label className="flex items-center gap-2 text-sm text-[#e9dcc3] cursor-pointer">
                  <input
                    type="radio"
                    name="asr-school"
                    value="1"
                    checked={school === 1}
                    onChange={() => { setSchool(1); trackEvent('school_hanafi'); }}
                    className="accent-[#d4af37]"
                  />
                  Hanafi
                </label>
              </div>
              <p className="mt-2 text-xs text-[#e9dcc3]/60">
                ISNA method for all prayers. Hanafi only moves Asr later; Fajr and Suhoor times do not change. Saved on this device.
              </p>
            </fieldset>
            {loading ? (
              <div className="flex items-center justify-center h-[200px]">
                <Loader2 className="w-8 h-8 animate-spin text-[#d4af37]" />
              </div>
            ) : error ? (
              <div className="p-4 rounded-lg bg-rose-50 border border-rose-200">
                <div className="flex items-start gap-2">
                  <div className="text-rose-500 mt-0.5">⚠️</div>
                  <div>
                    <p className="text-rose-700 font-medium mb-1">Location Error</p>
                    <p className="text-rose-600 text-sm">{error.message}</p>
                    {error.type === 'LOCATION' && (
                      <ul className="mt-2 text-sm text-rose-600 list-disc list-inside">
                        <li>Make sure the city name is spelled correctly</li>
                        <li>Verify that the city exists in the specified country</li>
                        <li>Try using a major city nearby</li>
                      </ul>
                    )}
                    <button
                      type="button"
                      onClick={() => { trackEvent('times_retry_clicked'); setRetryCount((count) => count + 1); }}
                      className="mt-3 bg-rose-600 hover:bg-rose-700 text-white text-sm font-medium py-2 px-4 rounded-lg transition-colors"
                    >
                      Try again
                    </button>
                  </div>
                </div>
              </div>
            ) : prayerTimes ? (
              <div className="space-y-4">
                <div className="text-sm text-[#e9dcc3]/60 mb-4">
                  <p>Calculation Method: {prayerTimes.method.name} • Asr: {school === 1 ? 'Hanafi' : 'Shafi'}</p>
                  <p>Timezone: {prayerTimes.timezone}</p>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  {Object.entries(prayerTimes)
                    .filter(([key]) => ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'].includes(key))
                    .map(([prayer, time]) => {
                      const isPrayerFajr = prayer === 'Fajr';
                      const shouldHighlight = isPrayerFajr && isNearFajr;
                      const formattedTime = formatPrayerTime(time);
                      const displayTime = isPrayerFajr ? `${formattedTime} (${fajrLabel})` : formattedTime;
                      
                      return (
                        <div
                          key={prayer}
                          className={`bg-[#071e1b]/70 p-3 rounded-lg ${
                            shouldHighlight ? 'ring-2 ring-red-500' : ''
                          }`}
                        >
                          <div className="text-sm text-[#e9dcc3]/60">{prayer}</div>
                          <div className={`text-lg font-semibold ${
                            shouldHighlight ? 'text-red-400' : ''
                          }`}>
                            {displayTime}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <div className="bg-[#122f28]/70 backdrop-blur-sm rounded-xl p-6 shadow-lg mb-8 border border-[#d4af37]/40 hover:border-[#d4af37] transition-colors">
          <h2 className="text-xl font-semibold mb-2 text-[#d4af37]">3. Plan your night</h2>
          <p className="text-sm text-[#e9dcc3]/80 mb-4">
            Two ways to the same night. Start from when you go to bed, or work backwards from when you want to wake.
          </p>
          <div className="flex flex-wrap gap-2 mb-6" role="group" aria-label="Planning direction">
            <button
              type="button"
              aria-pressed={plannerMode === 'bedtime'}
              onClick={() => { setPlannerMode('bedtime'); trackEvent('planner_mode_bedtime'); }}
              className={`px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${plannerMode === 'bedtime' ? 'bg-[#d4af37] text-[#071e1b] border-[#d4af37]' : 'bg-[#071e1b]/70 text-[#e9dcc3] border-[#d4af37]/40 hover:border-[#d4af37]'}`}
            >
              I know my bedtime
            </button>
            <button
              type="button"
              aria-pressed={plannerMode === 'wake'}
              onClick={() => { setPlannerMode('wake'); trackEvent('planner_mode_wake'); }}
              className={`px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${plannerMode === 'wake' ? 'bg-[#d4af37] text-[#071e1b] border-[#d4af37]' : 'bg-[#071e1b]/70 text-[#e9dcc3] border-[#d4af37]/40 hover:border-[#d4af37]'}`}
            >
              I know my wake-up time
            </button>
          </div>

          {plannerMode === 'bedtime' ? (
            <div className="grid gap-6 md:grid-cols-2">
              <div>
                <label htmlFor="bedTime" className="block text-sm font-medium text-[#e9dcc3] mb-2">
                  I plan to go to bed at:
                  <span className="ml-2 text-[#d4af37] text-xs font-normal">
                    (includes 15-minute buffer to fall asleep)
                  </span>
                </label>
                <input
                  type="time"
                  id="bedTime"
                  value={`${bedTime.getHours().toString().padStart(2, '0')}:${bedTime.getMinutes().toString().padStart(2, '0')}`}
                  onChange={handleBedTimeChange}
                  className="w-full bg-[#071e1b]/70 text-[#f5f0e6] px-4 py-2 rounded-lg border border-[#d4af37]/40 focus:ring-2 focus:ring-[#d4af37] focus:border-[#d4af37] focus:outline-none"
                />
                <p className="mt-2 text-sm text-[#d4af37]">
                  Actual sleep start: {formatInstant(new Date(effectiveBedTime.getTime() + 15 * 60000), displayTimezone)}
                </p>
                <p className="mt-2 text-xs text-[#e9dcc3]/60">
                  Bedtime is anchored to Fajr: an evening bedtime counts as the night before Fajr, an after-midnight bedtime counts as the same morning as Fajr.
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="grid gap-6 md:grid-cols-2">
                <div>
                  <label htmlFor="desiredWakeTime" className="block text-sm font-medium text-[#e9dcc3] mb-2">
                    I want to wake up at:
                  </label>
                  <input
                    type="time"
                    id="desiredWakeTime"
                    value={desiredWakeTime}
                    onChange={(event) => { setDesiredWakeTime(event.target.value); setDesiredWakeTouched(true); trackEvent('bedtime_changed'); }}
                    className="w-full bg-[#071e1b]/70 text-[#f5f0e6] px-4 py-2 rounded-lg border border-[#d4af37]/40 focus:ring-2 focus:ring-[#d4af37] focus:border-[#d4af37] focus:outline-none"
                  />
                  <p className="mt-2 text-xs text-[#e9dcc3]/60">
                    Defaults to 60 minutes before Fajr. Change it to the time you want for Suhoor.
                  </p>
                </div>
                <div>
                  <span className="block text-sm font-medium text-[#e9dcc3] mb-2">Sleep I want:</span>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Sleep target">
                    {sleepTargetOptions.map((target) => (
                      <button
                        key={target}
                        type="button"
                        aria-pressed={sleepTargetMinutes === target}
                        onClick={() => setSleepTargetMinutes(target)}
                        className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${sleepTargetMinutes === target ? 'bg-[#d4af37] text-[#071e1b] border-[#d4af37]' : 'bg-[#071e1b]/70 text-[#e9dcc3] border-[#d4af37]/40 hover:border-[#d4af37]'}`}
                      >
                        {formatDuration(target / 60)}
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-[#e9dcc3]/60">
                    Actual sleep, not time in bed. Adults generally need at least 7 hours of sleep regularly.
                  </p>
                </div>
              </div>

              {fajrTime && desiredWakeInstant && reverseBedtimeInstant && reverseMinutesToFajr !== null && (
                <div className="bg-[#071e1b]/70 rounded-lg p-4 border border-[#d4af37]/40">
                  <p className="text-sm text-[#e9dcc3]/70 mb-1">To wake at {formatInstant(desiredWakeInstant, displayTimezone)} and get {formatDuration(sleepTargetMinutes / 60)} of sleep, go to bed by:</p>
                  <p className="text-3xl font-bold text-[#d4af37] mb-2">
                    {formatInstant(reverseBedtimeInstant, displayTimezone)}
                    <span className="text-base font-medium text-[#e9dcc3]/80 ml-2">
                      {reverseBedtimeInstant.getTime() < fajrTime.getTime() - 12 * 60 * 60000 ? 'the evening before' : 'early this morning'}
                    </span>
                  </p>
                  <p className="text-sm text-[#e9dcc3]/80">
                    That is {formatDuration((sleepTargetMinutes + 15) / 60)} in bed, including the 15-minute fall-asleep buffer.
                    Your wake time is {reverseMinutesToFajr > 0 ? `${formatMinutesDuration(reverseMinutesToFajr)} before Fajr` : reverseMinutesToFajr === 0 ? 'at Fajr' : `${formatMinutesDuration(reverseMinutesToFajr)} after Fajr`}.
                  </p>
                  {reverseMinutesToFajr >= 30 && (
                    <p className="text-sm font-medium text-[#d4af37] mt-2">🌙 You also have time for Tahajjud</p>
                  )}
                  {reverseWindow === 'suggested' && (
                    <p className="text-sm text-teal-300 mt-2">✨ Suggested for Suhoor — 20–90 minutes before Fajr.</p>
                  )}
                  {reverseWindow === 'tight' && (
                    <p className="text-sm text-yellow-300 mt-2">⚡️ Tight for Suhoor — under 20 minutes before Fajr. You will be rushing.</p>
                  )}
                  {reverseWindow === 'late' && (
                    <p className="text-sm text-red-300 mt-2">😴 Too late for Suhoor — that wake time is at or after Fajr. Pick an earlier wake time.</p>
                  )}
                  {reverseBedtimePassed && (
                    <p className="text-sm text-yellow-300 mt-2">That bedtime has already passed for this Fajr. Use this as tomorrow&rsquo;s plan, or pick a shorter sleep target or a later wake time.</p>
                  )}
                  <div className="mt-4 pt-3 border-t border-[#d4af37]/20">
                    <p className="text-xs font-medium text-[#e9dcc3]/70 mb-2">Other sleep targets, same wake time:</p>
                    <ul className="grid gap-1 sm:grid-cols-2 text-sm text-[#e9dcc3]/80">
                      {sleepTargetOptions.map((target) => {
                        const bed = new Date(desiredWakeInstant.getTime() - (target + 15) * MILLISECONDS_IN_MINUTE);
                        return (
                          <li key={target}>
                            {formatDuration(target / 60)} of sleep → bed by {formatInstant(bed, displayTimezone)}
                          </li>
                        );
                      })}
                    </ul>
                    <p className="text-xs text-[#e9dcc3]/60 mt-3">
                      This is a sleep-duration plan, not a cycle plan — you may wake mid-cycle, which can feel groggier than a cycle-aligned wake time. For a cycle-aligned option, use &ldquo;I know my bedtime&rdquo; above.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="bg-[#122f28]/70 backdrop-blur-sm rounded-xl p-6 shadow-lg border border-[#d4af37]/40 hover:border-[#d4af37]">
          <div className="mb-6">
            <div className="flex items-center gap-3 mb-2">
              <Star className="w-5 h-5 text-[#d4af37]" />
              <h2 className="text-xl font-semibold text-[#d4af37]">Suggested Wake-up Times (Estimates)</h2>
            </div>
            {fajrTime && (
              <div className="mt-2 p-3 bg-[#071e1b]/70 rounded-lg border border-[#d4af37]/40">
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  <img src={moonIconPath} alt="Moon" className="w-4 h-4 text-[#d4af37]" />
                  <span className="text-[#d4af37] font-medium">
                    {fajrLabel}&rsquo;s Fajr: {prayerTimes?.Fajr ? formatPrayerTime(prayerTimes.Fajr) : ''}
                  </span>
                  <span className="text-[#e9dcc3]/70 text-sm">
                    • Suhoor window: {formatInstant(new Date(fajrTime.getTime() - 90 * MILLISECONDS_IN_MINUTE), displayTimezone)} – {formatInstant(new Date(fajrTime.getTime() - 20 * MILLISECONDS_IN_MINUTE), displayTimezone)}
                  </span>
                </div>
              </div>
            )}
          </div>

          {plannerMode === 'bedtime' ? (
            <>
          <div className="mb-6 p-4 bg-[#071e1b]/60 rounded-lg border border-[#d4af37]/40">
            <div className="grid grid-cols-3 gap-4">
              <div className="flex items-center gap-3">
                <div className="w-4 h-4 rounded-full bg-teal-500"></div>
                <span className="text-sm font-medium text-[#e9dcc3]">✨ Suggested Suhoor window</span>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-4 h-4 rounded-full bg-yellow-600"></div>
                <span className="text-sm font-medium text-[#e9dcc3]">⚡️ Tight Suhoor window</span>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-4 h-4 rounded-full bg-red-500"></div>
                <span className="text-sm font-medium text-[#e9dcc3]">😴 Missed Suhoor</span>
              </div>
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            {sleepSchedule.sleepCycles.map((cycle) => {
              const timeToFajr = fajrTime ? fajrTime.getTime() - cycle.wakeTime.getTime() : 0;
              const minutesToFajr = Math.floor(timeToFajr / MILLISECONDS_IN_MINUTE);
              
              // Match the copy on the page: green means 20-90 minutes
              // before Fajr. The old check also required being within
              // 30 minutes of 45, which quietly shrank the green
              // window to about 20-75 minutes.
              const isRecommendedForFajr = fajrTime &&
                minutesToFajr >= 20 && minutesToFajr <= 90;
              
              const isWarningTime = fajrTime && 
                timeToFajr > 0 && 
                timeToFajr < 20 * MILLISECONDS_IN_MINUTE;
                
              const isLateWakeup = fajrTime && 
                cycle.wakeTime.getTime() >= fajrTime.getTime();

              return (
                <div 
                  key={cycle.cycles}
                  className={`p-4 rounded-lg border transition-all duration-200 ${
                    isRecommendedForFajr
                      ? 'bg-teal-50/90 border-teal-300 scale-105 shadow-md transform hover:scale-110'
                      : isWarningTime
                      ? 'bg-yellow-100/95 border-yellow-500'
                      : isLateWakeup
                      ? 'bg-red-50/90 border-red-300 scale-100 hover:scale-95 opacity-80 hover:opacity-70'
                      : 'bg-[#122f28]/70 border-[#d4af37]/40'
                  }`}
                >
                  <div className="text-center space-y-2">
                    <p className={`text-2xl font-bold ${
                      isLateWakeup 
                        ? 'text-red-700' 
                        : isWarningTime
                        ? 'text-yellow-900'
                        : isRecommendedForFajr 
                        ? 'text-teal-700' 
                        : 'text-[#e9dcc3]'
                    }`}>
                      {formatInstant(cycle.wakeTime, displayTimezone)}
                    </p>
                    <p className={`text-sm font-medium ${
                      isLateWakeup 
                        ? 'text-red-600' 
                        : isWarningTime
                        ? 'text-yellow-700'
                        : isRecommendedForFajr 
                        ? 'text-teal-600' 
                        : 'text-[#d4af37]'
                    }`}>
                      {cycle.cycles} cycles ({formatDuration(cycle.totalDuration)} total)
                    </p>
                    <p className={`text-xs ${
                      isLateWakeup
                        ? 'text-red-700'
                        : isWarningTime
                        ? 'text-yellow-800'
                        : isRecommendedForFajr
                        ? 'text-teal-700'
                        : 'text-[#e9dcc3]/70'
                    }`}>
                      {cycle.cycles >= 5 ? 'Full night' : cycle.cycles === 4 ? 'Short night' : 'Very short night'}
                    </p>
                    {fajrTime && (
                      <p className={`text-xs ${
                        isLateWakeup
                          ? 'text-red-600'
                          : isWarningTime
                          ? 'text-yellow-800'
                          : isRecommendedForFajr
                          ? 'text-teal-700'
                          : 'text-[#e9dcc3]/60'
                      }`}>
                        {minutesToFajr > 0
                          ? `${formatMinutesDuration(minutesToFajr)} before Fajr`
                          : minutesToFajr === 0
                            ? 'At Fajr'
                            : `${formatMinutesDuration(minutesToFajr)} after Fajr`}
                      </p>
                    )}
                    {/* Tahajjud encouragement: only before Fajr, with
                        at least 30 minutes to spare, so there is time
                        for Tahajjud as well as Suhoor. Late and tight
                        cards (under 30 minutes) never show this. */}
                    {fajrTime && minutesToFajr >= 30 && (
                      <p className={`text-xs font-medium ${
                        isRecommendedForFajr
                          ? 'text-teal-700'
                          : 'text-[#d4af37]'
                      }`}>
                        🌙 You also have time for Tahajjud
                      </p>
                    )}
                    {isRecommendedForFajr && (
                      <span className="inline-block mt-2 px-4 py-1.5 bg-teal-100/90 text-teal-800 text-xs font-medium rounded-full border border-teal-300 shadow-sm shadow-teal-200/50 ring-1 ring-teal-400/30">
                        ✨ Suggested for Suhoor
                      </span>
                    )}
                    {isWarningTime && (
                      <span className="inline-block mt-2 px-3 py-1 bg-yellow-100/95 text-yellow-900 text-xs font-medium rounded-full border border-yellow-500 shadow-sm shadow-yellow-200/50 ring-1 ring-yellow-400/30">
                        ⚡️ Hurry up for Suhoor!
                      </span>
                    )}
                    {isLateWakeup && (
                      <span className="inline-block mt-2 px-3 py-1 bg-red-100/90 text-red-800 text-xs font-medium rounded-full border border-red-300 shadow-sm shadow-red-200/50 ring-1 ring-red-400/30 opacity-90">
                        😴 Too late for Suhoor
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
            </>
          ) : (
            <p className="text-sm text-[#e9dcc3]/80">
              You are planning from your wake-up time, so your recommended bedtime is shown above, in step 3.
              Switch back to &ldquo;I know my bedtime&rdquo; to see cycle-aligned wake-up times instead.
            </p>
          )}
        </div>

        <div className="mt-4 space-y-4">
          <div className="bg-[#071e1b]/70 backdrop-blur-sm rounded-lg p-4 border border-[#d4af37]/40">
            <p className="text-sm text-[#e9dcc3]/80">
              A Suhoor planning aid, not a medical or certified sleep app.
              Wake-up times are estimates based on average 90-minute cycles
              and a 15-minute fall-asleep buffer. They are suggestions to
              help you wake in time for Suhoor and Fajr feeling less groggy,
              not a guarantee. Fajr is fetched for the actual target date
              (today after midnight, tomorrow in the evening), in your
              city&rsquo;s timezone. If you regularly wake groggy, snore heavily,
              or struggle to stay asleep, please speak to a clinician.
            </p>
          </div>
          <div className="bg-[#071e1b]/70 backdrop-blur-sm rounded-lg p-4 text-sm text-[#e9dcc3]/80 border border-[#d4af37]/40">
            <div className="flex items-start gap-2">
              <img src={moonIconPath} alt="Moon" className="w-4 h-4 text-[#d4af37] mt-0.5" />
              <p>
                Includes 15-minute buffer to account for time to fall asleep. 
                Each sleep cycle is about 90 minutes, but real cycles vary roughly 70-120 minutes, so these are estimates, not exact times. Green times give you 20-90 minutes 
                before Fajr, a suggested window for Suhoor.
              </p>
            </div>
          </div>

          <div className="bg-[#071e1b]/70 backdrop-blur-sm rounded-lg p-4 border border-[#d4af37]/40">
            <div className="flex items-start gap-2 mb-3">
              <div className="flex-shrink-0">
                <Clock className="w-4 h-4 text-[#d4af37] mt-1" />
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-[#d4af37]">About Sleep Cycles</h3>
                <p className="text-sm text-[#e9dcc3]/80">
                  Sleep cycles typically last 70-120 minutes, with each cycle consisting of different stages of sleep. The calculator uses an average of 90 minutes for planning. 
                  Waking up at the end of a cycle helps you feel more refreshed.
                </p>
                <div className="pt-2 space-y-1">
                  <p className="text-xs text-[#e9dcc3]/60">Academic Reference:</p>
                  <ul className="text-xs text-[#e9dcc3] space-y-1">
                    <li>
                      <a href="https://www.sleepfoundation.org/stages-of-sleep" 
                         target="_blank" 
                         rel="noopener noreferrer"
                         className="hover:text-[#d4af37] underline">
                        "Stages of Sleep" - National Sleep Foundation
                      </a>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
          <div className="bg-[#071e1b]/70 backdrop-blur-sm rounded-lg p-4 border border-[#d4af37]/40">
            <div className="flex items-start gap-2 mb-3">
              <div className="flex-shrink-0">
                <Clock className="w-4 h-4 text-[#d4af37] mt-1" />
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-[#d4af37]">🌙 Set yourself up for a good night's sleep</h3>
                <p className="text-sm text-[#e9dcc3]/80">
                  A good wake-up starts the night before. These are general
                  habits, not medical advice, and they work best together,
                  not as a single trick.
                </p>
                <ul className="text-sm text-[#e9dcc3]/80 space-y-2 list-disc list-inside">
                  <li>Keep bedtime and wake time as regular as you can, even on non-fasting days — regularity strengthens your body clock.</li>
                  <li>Wind down 30 minutes before bed: dim the lights, put screens down, and leave heavy news and work for tomorrow.</li>
                  <li>Keep the room cool, dark, and quiet — around 65°F / 18°C if you can — so street light or early light does not wake you early.</li>
                  <li>After Iftar, keep caffeine low. Caffeine blocks sleep pressure and can fragment deep sleep, even when you still fall asleep — so try smaller amounts, or non-caffeinated or decaf versions, especially close to bedtime.</li>
                  <li>Keep Suhoor and Iftar balanced, not too heavy, spicy, or sugary right before bed. Spread water between Iftar and Suhoor instead of one big rush at Suhoor.</li>
                  <li>After Fajr, get morning light and a short walk. It helps shake off grogginess and anchors the next night's sleep.</li>
                  <li>If you nap in the day, keep it short — about 20–30 minutes — or a full cycle, and not too late, so night sleep still comes easily.</li>
                  <li>When you wake, turn the light on, drink water, and move. No snooze — grogginess fades faster with light and movement than with lying back down.</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default App;