const retiredSupplyHelperNames = {
  "getCirculatingRaw": true,
  "getPrevDayRaw": true,
  "getPrevMonthRaw": true,
  "getPrevWeekRaw": true,
  "sumPegBuckets": true,
};

export const supplyRules = {
  "no-zero-coercing-supply-helpers": {
    meta: {
      type: "problem",
      schema: [],
      messages: { unavailable: "Deleted zero-coercing supply helper: use the OrNull variant and explicitly preserve unavailable supply." },
    },
    create(context) {
      return {
        Identifier(node) {
          if (Object.hasOwn(retiredSupplyHelperNames, node.name)) context.report({ node, messageId: "unavailable" });
        },
        "MemberExpression[computed=true] > Literal.property"(node) {
          if (Object.hasOwn(retiredSupplyHelperNames, node.value)) context.report({ node, messageId: "unavailable" });
        },
      };
    },
  },
};
