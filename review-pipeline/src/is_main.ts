import { existsSync, realpathSync } from "node:fs";

// Not import.meta.main: Node before 22.18 and 24.2 lacks it, and a gate would then do nothing and exit 0.
export const isMain = (meta: ImportMeta) => {
  const entry = process.argv[1];
  return !!entry && existsSync(entry) && realpathSync(entry) === meta.filename;
};
