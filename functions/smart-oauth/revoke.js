import { handleSmartRevoke } from '../_lib/smart-connector-oauth.js';
export const onRequest = ({ request, env }) => handleSmartRevoke(request, env);
