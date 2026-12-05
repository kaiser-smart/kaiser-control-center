import { handleSmartProtectedResourceMetadata } from '../../_lib/smart-connector-oauth.js';
export const onRequest = ({ request }) => handleSmartProtectedResourceMetadata(request);
