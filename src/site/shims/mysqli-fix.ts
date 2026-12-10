/**
 * The global mysqli names over the shim classes, declared only while the claim in `SHIM_CLAIMS` covers the
 * whole API. The claim is the one place that decides, so `class_exists("mysqli")` and
 * `extension_loaded("mysqli")` cannot disagree.
 * @module
 */
import { MYSQLI_SURFACE_PHP } from '../generated/mysqli-surface';
import { EXTENSION_TABLE } from './extension-table';

/** the surface to run at boot, or nothing while the claim does not cover the API */
export const MYSQLI_FIX = EXTENSION_TABLE.mysqli === undefined ? '' : MYSQLI_SURFACE_PHP;
