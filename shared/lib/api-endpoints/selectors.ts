import type {
  EndpointDefinition,
  EndpointDependency,
  EndpointKey,
  EndpointProbeGroup,
} from "./definitions";
import { ENDPOINT_DEFINITIONS, getEndpointDefinitionByKey } from "./definitions";

interface EndpointDefinitionProbe {
  source: "endpoint-definition";
  key: string;
  definitionPath: string;
  path: string;
  group: EndpointProbeGroup;
  probeSemanticKind?: EndpointDefinition["probeSemanticKind"];
}

export function isStaticEndpointPath(path: string): boolean {
  return !path.includes(":") && !path.includes("*");
}

function isStaticEndpointDefinition(endpoint: Pick<EndpointDefinition, "path">): boolean {
  return isStaticEndpointPath(endpoint.path);
}

export const STATIC_ENDPOINT_ROUTE_DEFINITIONS: readonly EndpointDefinition[] =
  ENDPOINT_DEFINITIONS.filter(isStaticEndpointDefinition);

const ENDPOINT_DEFINITION_PROBES: readonly EndpointDefinitionProbe[] = ENDPOINT_DEFINITIONS.flatMap(
  (endpoint) => {
    if (!endpoint.probeGroup) return [];
    return [
      {
        source: "endpoint-definition",
        key: endpoint.key,
        definitionPath: endpoint.path,
        path: endpoint.probePath ?? endpoint.path,
        group: endpoint.probeGroup,
        ...(endpoint.probeSemanticKind ? { probeSemanticKind: endpoint.probeSemanticKind } : {}),
      },
    ];
  },
);

export function getStaticEndpointDependenciesByKey(key: EndpointKey | string): readonly EndpointDependency[] | undefined {
  const endpoint = getEndpointDefinitionByKey(key as EndpointKey);
  return endpoint && isStaticEndpointDefinition(endpoint) ? endpoint.routeDependencies ?? [] : undefined;
}

export function getProbePaths(group: EndpointProbeGroup): string[] {
  return ENDPOINT_DEFINITION_PROBES.filter((probe) => probe.group === group).map((probe) => probe.path);
}

export function getEndpointProbeDescriptors(
  group: EndpointProbeGroup,
): { path: string; probeSemanticKind?: EndpointDefinition["probeSemanticKind"] }[] {
  return ENDPOINT_DEFINITION_PROBES.filter((probe) => probe.group === group).map((probe) => ({
    path: probe.path,
    probeSemanticKind: probe.probeSemanticKind,
  }));
}
