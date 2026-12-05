import { handleSmartAuthorizationMetadata } from '../../_lib/smart-connector-oauth.js';
export const onRequest = ({ request }) => handleSmartAuthorizationMetadata(request);
