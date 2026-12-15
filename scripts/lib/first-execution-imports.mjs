import { registerHooks } from "node:module";

// Native Node needs extensions on the schedule registry's local imports.
// Keep the shim scoped to that graph: editing these shared modules solely
// for the monitor would rotate the Safety Score evaluation-build digest.
const shared = new URL("../../shared/lib/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(shared) && /^\.\/[\w-]+$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
