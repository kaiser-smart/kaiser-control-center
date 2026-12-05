import { handleSmartRegister } from '../_lib/smart-connector-oauth.js';
export const onRequest = ({ request, env }) => handleSmartRegister(request, env);
