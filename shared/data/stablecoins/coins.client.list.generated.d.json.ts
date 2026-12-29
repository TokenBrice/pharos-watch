type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

interface ClientListAsset {
  fields: string[][];
  rows: JsonValue[][];
}

declare const clientListAsset: ClientListAsset;
export default clientListAsset;
