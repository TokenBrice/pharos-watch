import type { EntityAliasBinding } from "../../types/entities";

interface EntityAliasesAsset {
  schemaVersion: 1;
  aliases: EntityAliasBinding[];
}

declare const entityAliasesAsset: EntityAliasesAsset;
export default entityAliasesAsset;
