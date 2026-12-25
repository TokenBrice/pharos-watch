export interface SchemaDictionaryFragment {
  /** Exact dotted path overrides, e.g. `"HealthResponse.mintBurn.sync.status"` or `"SharedComponents.$defs.Shared_foo.bar"`. */
  readonly paths?: Readonly<Record<string, string>>;
  /** Schema-local field overrides keyed by component schema name, then property name. */
  readonly schemas?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** SharedComponents.$defs-local field overrides keyed by $def name, then property name. */
  readonly sharedDefs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface OpenApiFieldDictionaryAudit {
  totalProperties: number;
  explicitProperties: number;
  dictionaryProperties: number;
  undescribedProperties: number;
  undescribedPaths: string[];
  orphanPathKeys: string[];
  orphanSchemaFieldKeys: string[];
  orphanSharedDefFieldKeys: string[];
  orphanCommonFieldKeys: string[];
  hygieneViolations: string[];
}
