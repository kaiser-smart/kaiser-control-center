// Source clocks are not timezone-qualified. A one-day margin on both sides
// makes the provider predicate a superset of the requested Prague calendar day.
// Local DateStart/DateEnd fields still decide whether a job appears on that day.
const invalid=()=>{throw Object.assign(new Error('vistos_planning_window_invalid'),{code:'vistos_planning_window_invalid',status:400});};
export function praguePlanningDay(now=new Date().toISOString()){
 const date=new Date(now);if(!Number.isFinite(date.getTime()))invalid();
 return new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Prague',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
}
export function plannedJobsWindow(day){
 if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))invalid();
 const value=Date.parse(day+'T00:00:00Z');
 if(!Number.isFinite(value)||new Date(value).toISOString().slice(0,10)!==day)invalid();
 return {from:new Date(value-86400000).toISOString().slice(0,19),to:new Date(value+86400000).toISOString().slice(0,19)};
}
export function plannedJobsFilter(window){return {DateStart_To:window.to,DateEnd_From:window.from};}
export function plannedJobsEnabled(rules){return rules?.plannedFilterVerified===true&&rules.plannedDateRange===true&&rules.plannedField==='DateStart'&&rules.plannedEndField==='DateEnd'&&['DateStart','DateEnd'].every(k=>rules.verifiedFields?.includes(k))&&rules.detailOnImport===true&&rules.detailVerified===true;}
export function plannedJobsDue(checkpoint,day){
 const window=plannedJobsWindow(day);
 return checkpoint?.status!=='compared'||checkpoint.window_from!==window.from||checkpoint.window_to!==window.to;
}
function validWall(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value))return false;
 const date=new Date(value+'Z');return Number.isFinite(date.getTime())&&date.toISOString().slice(0,19)===value.slice(0,19);
}
export function plannedJobMatches(row,window){
 if(!validWall(row?.DateStart)||!validWall(row?.DateEnd))return false;
 const start=row.DateStart.slice(0,19),end=row.DateEnd.slice(0,19);
 return (start<window.to||(start===window.to&&!/[1-9]/.test(row.DateStart.split('.')[1]||'')))&&end>=window.from;
}
