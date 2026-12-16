import { ccsScheduled } from '../functions/_lib/ccs-store.js';
import { acquireMyFleetcorExport, getMyFleetcorSourceConfiguration } from '../functions/_lib/ccs-myfleetcor.js';
import { ccsFailure, ccsSafeRunnerResult, ccsSanitizedError } from '../functions/_lib/ccs-diagnostics.js';

export async function executeCcsScheduled(controller, env, dependencies = {}) {
  const scheduled = dependencies.scheduled || ccsScheduled;
  const configuration = dependencies.configuration || getMyFleetcorSourceConfiguration;
  const logger = dependencies.logger || console;
  let phase = 'configuration';
  try {
    const source = configuration(env);
    phase = 'runner';
    const result = ccsSafeRunnerResult(await scheduled(controller, env, acquireMyFleetcorExport, source));
    if (['failed', 'retry'].includes(result.status)) throw ccsSanitizedError(result, result.phase);
    logger.log('ccs_runner', result);
    return result;
  } catch (error) {
    const failure = ccsFailure(error, phase);
    logger.error('ccs_runner', { status: 'failed', ...failure });
    // Reject waitUntil so Cloudflare records a failed invocation. A catch that
    // merely logs would incorrectly turn runtime/source failures into outcome=ok.
    throw ccsSanitizedError(failure, failure.phase);
  }
}
export default {
  scheduled(controller, env, ctx) {
    ctx.waitUntil(executeCcsScheduled(controller, env));
  },
  fetch() { return new Response('Not found', { status: 404 }); }
};
