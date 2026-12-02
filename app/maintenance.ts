// Explicit maintenance mode used by the guarded NAS updater.
export function maintenanceEnabled(env:Record<string,string|undefined>=process.env){return env.PICKER_MAINTENANCE==='true';}
