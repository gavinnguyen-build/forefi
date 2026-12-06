import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Env lives in the repo-root .env (docs/ARCHITECTURE.md). Variables already set
// in the process environment win.
const rootEnv = path.resolve(process.cwd(), "../../.env");
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const config: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["pg"],
};

export default config;
