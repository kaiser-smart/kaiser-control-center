import { json, requireUserPermission } from '../../_lib/auth.js';
import { readCustomerDirectory, customerDirectoryError } from '../../_lib/customer-directory.js';

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, 'vistos', 'view');
  if (response) return response;
  try {
    return json(await readCustomerDirectory(env, 'companies', new URL(request.url).searchParams));
  } catch (error) {
    const failure = customerDirectoryError(error, 'companies');
    return json(failure.body, failure.status, failure.status === 429 ? { 'Retry-After': '60' } : {});
  }
}
