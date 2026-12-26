import { relative } from "node:path";
import { repoRoot } from "./architecture.mjs";
import { legacy } from "./legacy-allowlist.mjs";

function guard(message, listeners) {
  return {
    meta: { type: "problem", schema: [] },
    create(context) {
      const rule = context.id.slice(context.id.lastIndexOf("/") + 1);
      const file = relative(repoRoot, context.filename).replaceAll("\\", "/");
      const limit = legacy[rule]?.[file] ?? 0;
      let seen = 0;
      function report(node) {
        if (++seen > limit) context.report({ node, message });
      }
      return {
        ...listeners(report, context),
        "Program:exit"(node) {
          if (seen < limit) context.report({ node, message: `Lower the legacy allowance for ${rule} from ${limit} to ${seen}.` });
        },
      };
    },
  };
}

function name(node) {
  return node?.name ?? node?.value;
}

const assertions = new Set(["ChainExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

function unwrap(node) {
  while (assertions.has(node?.type)) node = node.expression;
  return node;
}

function numeric(node) {
  node = unwrap(node);
  return typeof node.value === "number" || (node.type === "BinaryExpression" && numeric(node.left) && numeric(node.right));
}

function property(node) {
  return node.type === "MemberExpression" ? name(node.property) : name(node);
}

function envReference(node) {
  return node && (property(node) === "env" || (node.type === "MemberExpression" && envReference(node.object)));
}

function returnsResult(node, context) {
  let parent = node.parent;
  while (assertions.has(parent.type) || ["ConditionalExpression", "AwaitExpression"].includes(parent.type)) {
    parent = parent.parent;
  }
  if (parent.type !== "ReturnStatement" && parent.type !== "ArrowFunctionExpression") return false;
  // Cron modules also contain transport and classification helpers with their
  // own status vocabularies. Respect explicit non-CronResult return types.
  const fn = context.sourceCode.getAncestors(node).reverse().find((ancestor) =>
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(ancestor.type));
  return !fn?.returnType || /\bCronResult\b/.test(context.sourceCode.getText(fn.returnType))
    || node.properties.some((prop) => ["metadata", "itemCount", "productivity"].includes(name(prop.key)));
}

const rawElement = (tag, alternative) => guard(`Use ${alternative} instead of raw <${tag}>.`, (report) => ({
  JSXOpeningElement(node) {
    if (node.name.name === tag) report(node);
  },
}));

export const hardRules = {
  "no-dynamic-tailwind-classes": guard("Map variants to complete static Tailwind classes.", (report) => ({
    "JSXAttribute[name.name='className'] TemplateLiteral, CallExpression[callee.name=/^(cn|clsx|classNames)$/] TemplateLiteral"(node) {
      // A complete class followed by a conditional space-separated list is safe.
      const prefix = /(?:^|[\s:])!?(?:text|bg|border|ring|from|to|via|fill|stroke|p[trblxy]?|m[trblxy]?|gap|w|h|grid-cols|rounded|opacity|z)-[\w-]*$/;
      if (node.quasis.some(({ tail, value }) => !tail && (
        (value.raw.endsWith("-") && prefix.test(value.raw)) || /(?:^|[\s:])!?-?[\w-]+-\[[^\]]*$/.test(value.raw)
      ))) report(node);
    },
  })),
  "no-mono-uppercase-label": guard("Use sentence-case pharos-label or the hero pharos-eyebrow token.", (report, context) => ({
    "JSXAttribute[name.name='className']"(node) {
      const text = context.sourceCode.getText(node);
      if (!/\bfont-mono\b/.test(text) || !/\buppercase\b/.test(text)) return;
      const tag = node.parent.name;
      if (/^(?:label|legend|h[1-6]|th|dt|.*Label|.*Title|.*Heading)$/.test(tag.type === "JSXMemberExpression" ? tag.property.name : tag.name)
        || /\bpharos-(?:label|kicker)\b/.test(text)) report(node);
    },
  })),
  "no-raw-table": rawElement("table", "the shared Table component"),
  "no-raw-svg": rawElement("svg", "a shared icon or chart component"),
  "no-bare-details": rawElement("details", "DisclosurePanel or ModuleDisclosure"),
  "no-math-random": guard("Use deterministic rendering or useId for element IDs.", (report) => ({
    "CallExpression[callee.object.name='Math'][callee.property.name='random']": report,
  })),
  "require-polling-window": guard("Derive polling intervals with getPollingWindow or createApiPollingQueryOptions.", (report) => ({
    Property(node) {
      if (["staleTime", "refetchInterval"].includes(name(node.key)) && numeric(node.value)) report(node);
    },
  })),
  "no-nullable-supply-zero-fallback": guard("Preserve unavailable supply instead of defaulting to zero (ADR-28).", (report) => ({
    LogicalExpression(node) {
      const call = unwrap(node.left);
      if (["??", "||"].includes(node.operator) && unwrap(node.right).value === 0 && call.type === "CallExpression"
        && /^(?:getCirculatingRaw|getPrev(?:Day|Week|Month)Raw|getUsdMarketCapBaseline|sumPegBuckets)OrNull$/.test(property(unwrap(call.callee)))) report(node);
    },
  })),
  "require-cron-result-helper": guard("Use createCronResult with a machine-readable metadata.reason (ADR-31).", (report, context) => ({
    Property(node) {
      if (name(node.key) === "status" && ["degraded", "error"].includes(unwrap(node.value).value) && returnsResult(node.parent, context)) report(node);
    },
  })),
  "no-worker-module-env": guard("Pass Worker bindings per invocation. Never retain them in module state.", (report, context) => {
    return {
      MemberExpression(node) {
        if (property(node.object) === "process" && property(node) === "env") report(node);
      },
      VariableDeclarator(node) {
        if (!["Program", "ExportNamedDeclaration"].includes(node.parent.parent.type)) return;
        if (envReference(node.init) || (node.parent.kind !== "const" && /^(?:env|.*Env)$/.test(node.id.name))) report(node);
      },
      AssignmentExpression(node) {
        if (!envReference(node.right)) return;
        let target = node.left;
        while (target.type === "MemberExpression") target = target.object;
        if (target.type !== "Identifier") return;
        for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
          const binding = scope.set.get(target.name);
          if (!binding) continue;
          if (["module", "global"].includes(scope.type)) report(node);
          break;
        }
      },
    };
  }),
  "no-unbounded-worker-fanout": guard("Bound Worker fan-out with mapWithConcurrency.", (report) => ({
    "CallExpression[callee.object.name='Promise'][callee.property.name=/^all(Settled)?$/]"(node) {
      const items = unwrap(node.arguments[0]);
      const mapped = (item) => unwrap(item)?.type === "CallExpression" && property(unwrap(item).callee) === "map";
      if (mapped(items) || (items?.type === "ArrayExpression"
        && items.elements.some((item) => item?.type === "SpreadElement" && mapped(item.argument)))) report(node);
    },
  })),
};
