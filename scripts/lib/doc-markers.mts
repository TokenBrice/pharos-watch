export function docContractStartMarker(id: string): string {
  return `<!-- GENERATED-START: ${id} -->`;
}

export function docContractEndMarker(id: string): string {
  return `<!-- GENERATED-END: ${id} -->`;
}
