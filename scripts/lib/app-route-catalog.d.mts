export const APP_DYNAMIC_ROUTE_REPRESENTATIVES: Readonly<Record<string, string>>;
export const APP_STATIC_ROUTE_OVERRIDES: Readonly<Record<string, string>>;

export interface AppRouteCatalogEntry {
  template: string;
  route: string;
  dynamic: boolean;
}

export interface AppRouteCatalog {
  templates: string[];
  entries: AppRouteCatalogEntry[];
  routes: string[];
  unmappedTemplates: string[];
  staleOverrides: string[];
}

export function discoverAppPageTemplates(appDir?: string): string[];
export function resolveAppRouteCatalog(options?: { appDir?: string; strict?: boolean }): AppRouteCatalog;
export function getAllAppRoutes(options?: { appDir?: string; strict?: boolean }): string[];
