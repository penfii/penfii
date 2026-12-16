// One line per area that adds a settings category: `import '../../modules/<area>/settingsCategory'`. That module calls
// `registerSettingsCategory` (see ./registry.ts). Loaded here so the category exists before the modal or the phone list reads the registry.
import '../../modules/automation/settingsCategory'
export {}
