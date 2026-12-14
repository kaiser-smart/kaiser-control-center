import { handleVistosModuleRequest } from '../../../_lib/vistos-module.js';

export function onRequestGet(context) {
  return handleVistosModuleRequest(context, 'entity');
}
