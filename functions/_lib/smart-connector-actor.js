// Server-only request identity. No header, query argument or client body can set it.
// WeakMap entries are bound to the exact Request passed to an existing API handler.
const actors = new WeakMap();

export function bindSmartConnectorActor(request, actor) {
  if (!(request instanceof Request) || !actor?.userId || !Array.isArray(actor.scopes)) {
    throw new TypeError('Invalid connector identity');
  }
  if (actors.has(request)) throw new TypeError('Connector identity already bound');
  actors.set(request, Object.freeze({ sub: actor.userId, connector: true }));
}

export function smartConnectorActor(request) {
  return actors.get(request) || null;
}
