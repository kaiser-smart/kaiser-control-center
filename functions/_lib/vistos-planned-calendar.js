// Vistos Začátek/Konec define inclusive calendar days, independently of realization.
export function plannedCalendarRange(start, end) {
  const day = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?)?$/.test(value)) return null;
    const date=value.slice(0,10), stamp=Date.parse(date+'T00:00:00Z');
    return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===date?date:null;
  };
  const from=day(start),to=day(end);
  return from&&to&&from<=to?{from,to}:null;
}
