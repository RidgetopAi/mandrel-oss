/**
 * expressRouteEnumerator.ts — enumerate every route an Express 5 app/router will serve, from
 * its REAL router stack (route census). Never greps source text.
 *
 * Express 5 (router 2.x) drops a mount path as soon as `app.use('/x', ...)` returns: the Layer
 * keeps only a compiled matcher closure. `layer.route.path` survives for method routes, but a
 * mounted sub-router's prefix does not. So `installMountPathRecorder()` wraps `Router.use` ONCE
 * and stamps the mount path onto each Layer it pushes. It must run BEFORE the app is built; the
 * walk throws if it meets a `use` layer the recorder never saw (installed too late), so the
 * enumeration can never silently shrink.
 */
import express from 'express';
import { METHODS } from 'node:http';

export interface EnumeratedRoute {
  /** GET|POST|PUT|PATCH|DELETE|ALL for a method route, `USE` for a prefix mount that answers itself. */
  method: string;
  /** Prefix + route path as mounted. */
  path: string;
}

type Layer = {
  route?: { path: string | string[]; methods: Record<string, boolean>; stack: unknown[] };
  handle: { stack?: Layer[] } & ((...a: unknown[]) => unknown);
  __mountPath?: string;
};
type RouterLike = { stack: Layer[]; use: (...a: unknown[]) => unknown };

const RECORDER = Symbol.for('mandrel.routeCensus.mountRecorderInstalled');

export function installMountPathRecorder(): void {
  // `express.Router()` returns a function whose prototype CHAIN ends at Router.prototype, which
  // is the object that owns `use` — patch there, not on the intermediate instance.
  let proto = Object.getPrototypeOf(express.Router());
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'use')) proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error('could not locate Router.prototype.use to record mount paths');
  proto = proto as RouterLike & { [RECORDER]?: true };
  if (proto[RECORDER]) return;
  const original = proto.use;
  proto.use = function (this: RouterLike, ...args: unknown[]) {
    const before = this.stack.length;
    const result = original.apply(this, args);
    const first = args[0];
    const pathless = typeof first === 'function' || (Array.isArray(first) && typeof first[0] === 'function');
    for (let i = before; i < this.stack.length; i++) this.stack[i]!.__mountPath = pathless ? '/' : String(first);
    return result;
  };
  proto[RECORDER] = true;
}

const join = (prefix: string, tail: string): string => {
  const joined = `${prefix}/${tail}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
};

function walk(stack: Layer[], prefix: string, out: EnumeratedRoute[]): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      let methods = Object.keys(layer.route.methods).filter((m) => layer.route!.methods[m]);
      // Express 5's `app.all()` registers the route once PER verb (no `_all` flag), so a route
      // carrying every http.METHODS verb is reported as the single `ALL` it was mounted as.
      if (methods.includes('_all') || METHODS.every((m) => methods.includes(m.toLowerCase()))) methods = ['_all'];
      for (const p of paths) {
        for (const m of methods) out.push({ method: m === '_all' ? 'ALL' : m.toUpperCase(), path: join(prefix, p) });
      }
      continue;
    }
    if (layer.__mountPath === undefined) {
      throw new Error('route enumerator met a `use` layer with no recorded mount path: installMountPathRecorder() must run before the app is built');
    }
    const mount = join(prefix, layer.__mountPath);
    if (Array.isArray(layer.handle.stack)) walk(layer.handle.stack, mount, out);
    else if (layer.__mountPath !== '/' && !hasRouterAt(stack, layer.__mountPath)) out.push({ method: 'USE', path: mount });
  }
}

/**
 * `app.use('/api/x', bearerAuth(), router)` pushes TWO layers at '/api/x': the guard and the
 * router. The guard is not a route (the router's own routes are what get enumerated), so a
 * function layer sharing its mount path with a sub-router is skipped. A function layer with NO
 * router beside it (`app.use('/v2/mcp', handler)`) answers on its own and IS a mount.
 */
function hasRouterAt(stack: Layer[], mountPath: string): boolean {
  return stack.some((l) => !l.route && l.__mountPath === mountPath && Array.isArray(l.handle.stack));
}

/** Every route/mount on an Express 5 app (or router), in registration order. */
export function enumerateExpressRoutes(appOrRouter: unknown): EnumeratedRoute[] {
  const stack = (appOrRouter as { router?: { stack: Layer[] } }).router?.stack ?? (appOrRouter as { stack?: Layer[] }).stack;
  if (!Array.isArray(stack)) throw new Error('not an Express 5 app/router: no router stack to enumerate');
  const out: EnumeratedRoute[] = [];
  walk(stack, '', out);
  return out;
}
