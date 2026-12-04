// The ONLY place route modules are listed (architecture §7.1). Append-only: Plan 2 adds projects, Plan 3 assets,
// Plan 4 world, Plan 5 layout, Plan 6 projector.

import type { AppContext } from '../../app.ts';
import type { Route } from '../router.ts';
import { assetRoutes } from './assets.ts';
import { authRoutes } from './auth.ts';
import { layoutRoutes } from './layout.ts';
import { packRoutes } from './pack.ts';
import { packsRoutes } from './packs.ts';
import { projectorRoutes } from './projector.ts';
import { projectRoutes } from './projects.ts';
import { worldRoutes } from './world.ts';

// `packsRoutes` is U1b's Packs API: uploads of a server folder or an NEI dump, the export jobs they start, and switching
// packs. Appended last, as every plan appends its own module.
export const ROUTE_MODULES: Array<(app: AppContext) => Route[]> = [
  authRoutes, packRoutes, projectRoutes, assetRoutes, worldRoutes, layoutRoutes, projectorRoutes, packsRoutes,
];
