import { handleSmartToken } from '../_lib/smart-connector-oauth.js';
export const onRequest = ({ request, env }) => handleSmartToken(request, env);
