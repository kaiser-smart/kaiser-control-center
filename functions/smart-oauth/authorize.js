import { handleSmartAuthorize } from '../_lib/smart-connector-oauth.js';
export const onRequest = ({ request, env }) => handleSmartAuthorize(request, env);
