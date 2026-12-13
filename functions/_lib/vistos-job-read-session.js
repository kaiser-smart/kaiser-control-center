import {loginVistosExecute} from './vistos-execute-client.js';

// The jobs queue creates and discards this cache for one installation/run only.
// No credentials or cookies are persisted or shared with a different request.
export async function getVistosJobReadSession(env,installation,{login=loginVistosExecute}={}) {
  const cache=env.vistosJobReadSessions;
  if(!(cache instanceof Map))return login(env);
  const key=JSON.stringify([installation,env.VISTOS_API_BASE_URL,env.VISTOS_API_USERNAME]);
  let pending=cache.get(key);
  if(!pending) {
    pending=login(env).catch(error=>{
      if(cache.get(key)===pending)cache.delete(key);
      throw error;
    });
    cache.set(key,pending);
  }
  return pending;
}
