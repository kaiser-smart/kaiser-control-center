// FCC operating rule confirmed by the owner on 2026-12-06. Czech local time.
export const FCC_OPERATING_RULE = Object.freeze({
  id: "fcc-brno", opensAt: "06:00", closesAt: "14:00", timezone: "Europe/Prague",
  weekdays: Object.freeze([1, 2, 3, 4, 5]), closedOnCzechHolidays: true,
  confirmedBy: "owner", confirmedOn: "2026-12-06"
});
function fccEasterSunday(year) {
  const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4;
  const f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30;
  const i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451);
  const month=Math.floor((h+l-7*m+114)/31),day=(h+l-7*m+114)%31+1;
  return new Date(Date.UTC(year,month-1,day,12));
}
export function fccOperatingWindow(routeDate) {
  const date=String(routeDate||"").slice(0,10);
  const parsed=new Date(date+"T12:00:00Z");
  const valid=/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===date;
  let reason=valid?"":"Pro FCC chybí platné datum.";
  if(valid) {
    const fixed=["01-01","05-01","05-08","07-05","07-06","09-28","10-28","11-17","12-24","12-25","12-26"];
    const easter=fccEasterSunday(parsed.getUTCFullYear());
    const movable=[-2,1].map(offset=>new Date(easter.getTime()+offset*86400000).toISOString().slice(0,10));
    if(fixed.includes(date.slice(5))||movable.includes(date)) reason="FCC Brno: o českém svátku je zavřeno.";
    else if(!FCC_OPERATING_RULE.weekdays.includes(parsed.getUTCDay())) reason="FCC Brno: v sobotu a neděli je zavřeno.";
  }
  return { label:"FCC Brno · Po–Pá 06:00–14:00 · mimo svátky", status:reason?"blocked":"confirmed",
    open:!reason, note:reason||"Vlastníkem potvrzeno: pracovní dny 06:00–14:00, české svátky zavřeno.",
    start:"06:00", end:"14:00", timezone:"Europe/Prague", date };
}
export function fccIsOpenAt(now=new Date()) {
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Prague",
    year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(now).map(p=>[p.type,p.value]));
  const window=fccOperatingWindow(parts.year+"-"+parts.month+"-"+parts.day);
  const time=parts.hour+":"+parts.minute;
  return window.open && time>=window.start && time<window.end;
}
